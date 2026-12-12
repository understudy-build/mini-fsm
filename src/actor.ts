import { schedule, systemClock } from "./clock.ts"
import {
  compiledSymbol,
  dispatchOutput,
  inFrom,
  keyChanged,
  matchesResetOn,
  resolveDelay,
  resolveDeps,
  runActivity,
  toTagged,
  type CompiledMachine,
  type CompiledScopedEffect,
} from "./internal.ts"
import { match, type Tagged } from "./match.ts"
import {
  ActorStopped,
  StepLimit,
  type Actor,
  type ActorArgs,
  type EventInput,
  type ActorMachine,
  type Scope,
  type StepRecord,
  type Trigger,
} from "./types.ts"
import { reconcile } from "./work.ts"

const reportAsyncError = (error: unknown) => {
  queueMicrotask(() => {
    throw error
  })
}

type ActivityState =
  | undefined
  | "settled"
  | { readonly controller: AbortController; readonly detach: boolean }

type TimerState =
  | undefined
  | "fired"
  | { readonly cancel: () => void; readonly token: { cancelled: boolean } }

type QueueItem<E extends Tagged> = {
  readonly trigger: Trigger<E>
  readonly stale?: () => boolean
}

type Waiter<S extends Tagged, E extends Tagged, O extends Tagged> = {
  readonly predicate: (record: StepRecord<S, E, O>) => boolean
  readonly resolve: (record: StepRecord<S, E, O>) => void
  readonly reject: (error: unknown) => void
  readonly cleanup: (() => void) | undefined
}

/**
 * Unless pinned with start(), the first subscriber starts the current
 * state's work, and the last unsubscribe clears timers and aborts activities (unless an `invoke`
 * sets `abortOnUnsubscribe: false`, in which case that single invoke finishes and commits without
 * starting subsequent work). Actor creation starts no work.
 */
export const actor = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  Public extends E = E,
>(
  fsm: ActorMachine<S, E, O, R, Public>,
  ...[options]: ActorArgs<S, E, O, R>
): Actor<S, E, O, Public> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const meta = (fsm as unknown as { readonly [compiledSymbol]?: CompiledMachine<S, E, O, R> })[
    compiledSymbol
  ]
  if (!meta) {
    throw new Error("Expected a Machine created by `machine()`")
  }
  const clock = options?.clock ?? systemClock
  const maxSteps = options?.maxSteps ?? 10_000
  if (maxSteps !== Infinity && (!Number.isSafeInteger(maxSteps) || maxSteps < 1)) {
    throw new RangeError("maxSteps must be a positive integer or Infinity")
  }
  const report = (error: unknown) => {
    try {
      if (options?.onError) options.onError(error)
      else reportAsyncError(error)
    } catch (failure) {
      reportAsyncError(failure)
    }
  }
  const slot = options?.slot
  const onStep = options?.onStep
  const onOutput = options?.onOutput
  const depsInput = options?.deps
  let resolvedInitial: S | undefined
  const getInitial = (): S => {
    if (resolvedInitial === undefined) {
      const init = options?.initial
      resolvedInitial = toTagged<S>(typeof init === "function" ? init() : (init ?? fsm.initial))
    }
    return resolvedInitial
  }

  let state = slot?.load() ?? getInitial()
  let pinned = false
  // Invalidate all senders together before the first synchronous abort callback.
  let lifetime = 0
  let activity: ActivityState
  const scopedEffects = new Map<string, AbortController>()
  let timer: TimerState
  const listeners = new Set<(state: S) => void>()
  const waiters = new Set<Waiter<S, E, O>>()
  const queue: Array<QueueItem<E>> = []
  let cursor = 0

  const active = () => pinned || listeners.size > 0
  const nodeFor = (s: S) => meta.states[s._tag]

  const clearTimer = () => {
    if (timer && timer !== "fired") {
      timer.token.cancelled = true
      timer.cancel()
    }
    timer = undefined
  }

  const leaveActivity = (force: boolean) => {
    if (activity === undefined) return
    if (activity === "settled") {
      activity = undefined
      return
    }
    if (!force && activity.detach) return
    const controller = activity.controller
    activity = undefined
    controller.abort()
  }

  const leaveScopedEffects = (prev?: S, next?: S) => {
    const toAbort: Array<AbortController> = []
    for (const entry of meta.scopedEffects) {
      const controller = scopedEffects.get(entry.name)
      if (!controller) continue
      if (
        next !== undefined &&
        inFrom(entry.from, next._tag) &&
        !(prev !== undefined && keyChanged(entry.key, prev, next))
      ) {
        continue
      }
      scopedEffects.delete(entry.name)
      toAbort.push(controller)
    }
    for (const controller of toAbort) controller.abort()
  }

  const deliver = (controller: AbortController, input: EventInput<E>) => {
    if (controller.signal.aborted) return
    try {
      enqueue({ _tag: "event", event: toTagged(input) }, () => controller.signal.aborted)
    } catch (error) {
      // A listener or handler bug must not reach the activity's catch handler.
      report(error)
    }
  }

  const makeEffectScope = (controller: AbortController, deps: R | undefined): Scope<E, R> => {
    const owner = lifetime
    const sendFromRun = (input: EventInput<E>) => {
      if (lifetime === owner) deliver(controller, input)
    }
    // `deps` is present iff `R` is declared on the machine, matching `Scope<E, R>`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (
      deps !== undefined
        ? { deps, send: sendFromRun, signal: controller.signal }
        : { send: sendFromRun, signal: controller.signal }
    ) as Scope<E, R>
  }

  const work =
    meta.work &&
    reconcile(meta.work, {
      clock,
      report,
      send: deliver,
      scope: (controller) => makeEffectScope(controller, resolveDeps(depsInput)),
    })

  const startActivity = () => {
    const node = nodeFor(state)
    if (!node?.invoke && !node?.effect) return
    const controller = new AbortController()
    const isAborted = () => controller.signal.aborted
    const deps = resolveDeps(depsInput)
    if (node.invoke) {
      const inv = node.invoke
      const handle = { controller, detach: inv.abortOnUnsubscribe === false }
      activity = handle
      const scope =
        deps !== undefined ? { deps, signal: controller.signal } : { signal: controller.signal }
      const settle = (trigger: Trigger<E>) => {
        if (controller.signal.aborted) return
        if (activity === handle) activity = "settled"
        try {
          enqueue(trigger, isAborted)
        } catch (error) {
          report(error)
        }
      }
      let promise: Promise<unknown>
      try {
        promise = Promise.resolve(inv.run(state, scope))
      } catch (error) {
        promise = Promise.reject(error)
      }
      void promise.then(
        (result) => settle({ _tag: "done", result }),
        (error: unknown) => settle({ _tag: "fail", error }),
      )
      return
    }
    activity = { controller, detach: false }
    void fsm.effect(state, makeEffectScope(controller, deps)).catch(report)
  }

  const startScopedEffect = (entry: CompiledScopedEffect<S, E, R>) => {
    const controller = new AbortController()
    scopedEffects.set(entry.name, controller)
    const deps = resolveDeps(depsInput)
    const scope = makeEffectScope(controller, deps) as {
      readonly deps?: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    }
    void runActivity(entry.start, entry.catch, state, scope).catch(report)
  }

  const startTimer = (ms: number) => {
    const token = { cancelled: false }
    const cancel = schedule(clock, {
      ms,
      fire: () => {
        try {
          enqueue({ _tag: "after", ms }, () => token.cancelled)
        } catch (error) {
          report(error)
        }
      },
    })
    timer = { cancel, token }
  }

  const ensureStarted = () => {
    if (!active()) return
    const snapshot = state
    const after = timer === undefined ? nodeFor(snapshot)?.after : undefined
    // Validate the entire plan before starting any work.
    const delay = after ? resolveDelay(after, snapshot) : undefined
    work?.plan(snapshot)
    if (activity === undefined) startActivity()
    for (const entry of meta.scopedEffects) {
      if (!active() || state !== snapshot) return
      if (!inFrom(entry.from, snapshot._tag) || scopedEffects.has(entry.name)) continue
      startScopedEffect(entry)
    }
    if (!active() || state !== snapshot) return
    if (timer === undefined && delay !== undefined) startTimer(delay)
    work?.start()
  }

  const notifyWaiters = (pending: ReadonlyArray<Waiter<S, E, O>>, record: StepRecord<S, E, O>) => {
    for (const waiter of pending) {
      if (!waiters.has(waiter)) continue
      let matched = false
      try {
        matched = waiter.predicate(record)
      } catch (error) {
        waiters.delete(waiter)
        waiter.cleanup?.()
        waiter.reject(error)
        continue
      }
      if (matched) {
        waiters.delete(waiter)
        waiter.cleanup?.()
        waiter.resolve(record)
      }
    }
  }

  const emitOutputs = (outputs: ReadonlyArray<O>) => {
    if (!onOutput) return
    for (const output of outputs) {
      dispatchOutput(onOutput, output, { subscribed: listeners.size > 0 })
    }
  }

  const cleanupIdle = () => {
    if (!active()) {
      lifetime++
      work?.stop()
      clearTimer()
      leaveActivity(false)
      leaveScopedEffects()
    }
  }

  // Leave, commit, save, observe, notify, run outputs, notify waiters, then start: listeners never
  // see a state its activity has not settled into, outputs see the committed state, and an activity
  // never starts for a state listeners have not seen.
  const runStep = (trigger: Trigger<E>) => {
    // Until dequeue, an earlier event can still cancel a fired timer by its token.
    if (trigger._tag === "after") timer = "fired"
    const pendingWaiters = [...waiters]
    const prev = state
    const prevNode = nodeFor(prev)
    const result = match(trigger, {
      event: ({ event }) => fsm.transition(prev, event),
      done: ({ result: value }) => fsm.done(prev, value),
      fail: ({ error }) => fsm.fail(prev, error),
      after: () => fsm.after(prev),
    })
    const record: StepRecord<S, E, O> = { prev, trigger, step: result }
    if ("state" in result && active()) {
      const after = nodeFor(result.state)?.after
      if (after) resolveDelay(after, result.state)
      work?.plan(result.state)
    }

    try {
      if (result._tag === "ignored") {
        onStep?.(record)
        return
      }
      if (result._tag === "refused") {
        onStep?.(record)
        emitOutputs(result.outputs)
        return
      }

      const next = result.state
      if (next._tag !== prev._tag || trigger._tag !== "event") {
        leaveActivity(true)
        clearTimer()
      } else {
        const eventTag = trigger.event._tag
        if (
          matchesResetOn(prevNode?.invoke?.resetOn, eventTag) ||
          keyChanged(prevNode?.invoke?.key, prev, next) ||
          matchesResetOn(prevNode?.effect?.resetOn, eventTag) ||
          keyChanged(prevNode?.effect?.key, prev, next)
        ) {
          leaveActivity(true)
        }
        if (
          prevNode?.after &&
          (matchesResetOn(prevNode.after.resetOn, eventTag) ||
            keyChanged(prevNode.after.key, prev, next) ||
            resolveDelay(prevNode.after, next) === undefined)
        ) {
          clearTimer()
        }
      }
      leaveScopedEffects(prev, next)

      state = next
      // An observer registered mid-dispatch already received its synchronous snapshot.
      const pending = [...listeners]
      slot?.save(state)
      onStep?.(record)
      for (const listener of pending) if (listeners.has(listener)) listener(state)
      emitOutputs(result.outputs)
    } finally {
      notifyWaiters(pendingWaiters, record)
      ensureStarted()
    }
  }

  // Run to completion: a send from inside an activity, listener, or output waits for the current
  // step. Checks `stale` again on dequeue so late queued work drops.
  const enqueue = (trigger: Trigger<E>, stale?: () => boolean) => {
    queue.push(stale ? { trigger, stale } : { trigger })
    if (queue.length > 1) return
    try {
      let steps = 0
      while (cursor < queue.length) {
        const { trigger: next, stale: dropped } = queue[cursor++]!
        if (dropped?.()) continue
        if (++steps > maxSteps) {
          throw new StepLimit(maxSteps, {
            state: state._tag,
            trigger: next._tag === "event" ? next.event._tag : next._tag,
          })
        }
        runStep(next)
      }
    } finally {
      cursor = 0
      queue.length = 0
    }
  }

  const send = (input: EventInput<Public>) =>
    enqueue({ _tag: "event", event: toTagged<Public>(input) })

  const subscribe = (listener: (state: S) => void) => {
    const entry = (next: S) => listener(next)
    listeners.add(entry)
    try {
      entry(state)
      if (queue.length === 0) ensureStarted()
    } catch (error) {
      listeners.delete(entry)
      cleanupIdle()
      throw error
    }
    return () => {
      listeners.delete(entry)
      cleanupIdle()
    }
  }

  const waitForStep = ((
    predicate: (record: StepRecord<S, E, O>) => boolean,
    waitOptions?: { readonly signal?: AbortSignal },
  ): Promise<StepRecord<S, E, O>> => {
    const signal = waitOptions?.signal
    if (signal?.aborted) return Promise.reject(signal.reason)
    return new Promise<StepRecord<S, E, O>>((resolve, reject) => {
      const onAbort = () => {
        waiters.delete(waiter)
        reject(signal!.reason)
      }
      const waiter: Waiter<S, E, O> = {
        predicate,
        resolve,
        reject,
        cleanup: signal ? () => signal.removeEventListener("abort", onAbort) : undefined,
      }
      waiters.add(waiter)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }) as Actor<S, E, O, Public>["waitForStep"]

  const stop = () => {
    pinned = false
    lifetime++
    listeners.clear()
    // Keep the drain lock while dropping queued follow-up steps.
    queue.length = cursor
    clearTimer()
    // Snapshot and clear handles and waiters before invoking any abort/reject callbacks.
    const toAbort: Array<AbortController> = []
    if (activity && activity !== "settled") {
      toAbort.push(activity.controller)
    }
    activity = undefined
    for (const controller of scopedEffects.values()) toAbort.push(controller)
    scopedEffects.clear()
    const pendingWaiters = [...waiters]
    waiters.clear()
    work?.stop()
    for (const controller of toAbort) controller.abort()
    for (const waiter of pendingWaiters) {
      waiter.cleanup?.()
      waiter.reject(new ActorStopped())
    }
  }

  // The matcher overloads narrow the state for a tag, a tag list, or a type guard.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const waitFor = (async (
    matcher: S["_tag"] | ReadonlyArray<S["_tag"]> | ((state: S) => boolean),
    waitOptions?: { readonly signal?: AbortSignal },
  ): Promise<S> => {
    waitOptions?.signal?.throwIfAborted()
    const check: (s: S) => boolean =
      typeof matcher === "function"
        ? matcher
        : Array.isArray(matcher)
          ? (s) => matcher.includes(s._tag)
          : (s) => s._tag === matcher
    if (check(state)) return state
    type Reached = StepRecord<S, E, O> & { readonly step: { readonly state: S } }
    const reached = await waitForStep(
      (record): record is Reached => "state" in record.step && check(record.step.state),
      waitOptions,
    )
    return reached.step.state
  }) as Actor<S, E, O, Public>["waitFor"]

  const running: Actor<S, E, O, Public> = {
    start: () => {
      if (!pinned) {
        pinned = true
        if (queue.length === 0) {
          try {
            ensureStarted()
          } catch (error) {
            pinned = false
            cleanupIdle()
            throw error
          }
        }
      }
      return running
    },
    get initial() {
      return getInitial()
    },
    get: () => state,
    send,
    can: (event, at) => fsm.can(at ?? state, toTagged<Public>(event)),
    subscribe,
    waitFor,
    waitForStep,
    stop,
  }
  return running
}
