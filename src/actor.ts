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
  type CompiledNode,
  type CompiledScopedEffect,
} from "./internal.ts"
import { match, type Tagged } from "./match.ts"
import {
  ActorStopped,
  type Actor,
  type ActorArgs,
  type EventInput,
  type Machine,
  type Scope,
  type StepRecord,
  type Trigger,
} from "./types.ts"

const MAX_TIMEOUT = 2_147_483_647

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
  | { readonly id: ReturnType<typeof setTimeout>; readonly token: { cancelled: boolean } }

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
 * Activities and timers run only while someone subscribes: the first subscriber starts the current
 * state's work, and the last unsubscribe clears timers and aborts activities (unless an `invoke`
 * sets `abortOnUnsubscribe: false`, in which case that single invoke finishes and commits without
 * starting subsequent work). An actor nobody subscribes to is inert, so React StrictMode and SSR
 * have no side effects.
 */
export const actor = <S extends Tagged, E extends Tagged, O extends Tagged = never, R = never>(
  fsm: Machine<S, E, O, R>,
  ...[options]: ActorArgs<S, E, O, R>
): Actor<S, E, O> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const meta = (fsm as unknown as { readonly [compiledSymbol]?: CompiledMachine })[compiledSymbol]
  if (!meta) {
    throw new Error("Expected a Machine created by `machine()`")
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
  let activity: ActivityState
  const scopedEffects = new Map<string, AbortController>()
  let timer: TimerState
  const listeners = new Set<(state: S) => void>()
  const waiters = new Set<Waiter<S, E, O>>()
  const queue: Array<QueueItem<E>> = []

  const nodeFor = (s: S) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    meta.states[s._tag] as CompiledNode<S, E, O, R> | undefined

  const clearTimer = () => {
    if (timer && timer !== "fired") {
      timer.token.cancelled = true
      clearTimeout(timer.id)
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

  const makeEffectScope = (controller: AbortController, deps: R | undefined): Scope<E, R> => {
    const isAborted = () => controller.signal.aborted
    const sendFromEffect = (input: EventInput<E>) => {
      if (controller.signal.aborted) return
      try {
        enqueue({ _tag: "event", event: toTagged<E>(input) }, isAborted)
      } catch (error) {
        // A listener or handler bug is not the activity failing: report it instead of reaching `catch`.
        reportAsyncError(error)
      }
    }
    // `deps` is present iff `R` is declared on the machine, matching `Scope<E, R>`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (
      deps !== undefined
        ? { deps, send: sendFromEffect, signal: controller.signal }
        : { send: sendFromEffect, signal: controller.signal }
    ) as Scope<E, R>
  }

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
          reportAsyncError(error)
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
    void fsm.effect(state, makeEffectScope(controller, deps))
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
    void runActivity(entry.start, entry.catch, state, scope)
  }

  const startTimer = (resolved?: number) => {
    if (listeners.size === 0) return
    const after = nodeFor(state)?.after
    if (!after) return
    const ms = resolved ?? resolveDelay(after, state)
    if (ms === undefined) return
    const token = { cancelled: false }
    const schedule = (remaining: number) => {
      const chunk = remaining > MAX_TIMEOUT ? MAX_TIMEOUT : remaining
      timer = {
        id: setTimeout(() => {
          if (token.cancelled) return
          const left = remaining - chunk
          if (left > 0) {
            schedule(left)
            return
          }
          timer = "fired"
          enqueue({ _tag: "after", ms }, () => token.cancelled)
        }, chunk),
        token,
      }
    }
    schedule(ms)
  }

  const ensureStarted = () => {
    if (listeners.size === 0) return
    const snapshot = state
    const after = timer === undefined ? nodeFor(snapshot)?.after : undefined
    // Validate delay before starting any activity so an invalid delay never leaks live work.
    const delay = after ? resolveDelay(after, snapshot) : undefined
    if (activity === undefined) startActivity()
    if (listeners.size === 0 || state !== snapshot) return
    for (const raw of meta.scopedEffects) {
      if (listeners.size === 0 || state !== snapshot) return
      if (!inFrom(raw.from, snapshot._tag) || scopedEffects.has(raw.name)) continue
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      startScopedEffect(raw as unknown as CompiledScopedEffect<S, E, R>)
    }
    if (listeners.size === 0 || state !== snapshot) return
    if (timer === undefined) startTimer(delay)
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
    if (listeners.size === 0) {
      clearTimer()
      leaveActivity(false)
      leaveScopedEffects()
    }
  }

  // Leave, commit, save, observe, notify, run outputs, notify waiters, then start: listeners never
  // see a state its activity has not settled into, outputs see the committed state, and an activity
  // never starts for a state listeners have not seen.
  const runStep = (trigger: Trigger<E>) => {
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
      slot?.save(state)
      onStep?.(record)
      for (const listener of listeners) listener(state)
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
      while (queue.length > 0) {
        const current = queue[0]!
        if (!current.stale?.()) runStep(current.trigger)
        queue.shift()
      }
    } finally {
      queue.length = 0
    }
  }

  const send = (input: EventInput<E>) => enqueue({ _tag: "event", event: toTagged<E>(input) })

  const subscribe = (listener: (state: S) => void) => {
    const entry = (next: S) => listener(next)
    // Call first: a throwing listener is never added, and it sees the state its activity starts from.
    entry(state)
    listeners.add(entry)
    // A step in progress starts the activity/timer itself, once its listeners and outputs have run.
    if (queue.length === 0) {
      try {
        ensureStarted()
      } catch (error) {
        listeners.delete(entry)
        cleanupIdle()
        throw error
      }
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
  }) as Actor<S, E, O>["waitForStep"]

  // Overload return types narrow `S` to `Variant<S, K>` or guard target `R` when matched.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const waitFor = ((
    matcher: S["_tag"] | ReadonlyArray<S["_tag"]> | ((state: S) => boolean),
    waitOptions?: { readonly signal?: AbortSignal },
  ): Promise<S> => {
    const signal = waitOptions?.signal
    if (signal?.aborted) return Promise.reject(signal.reason)
    const check: (s: S) => boolean =
      typeof matcher === "function"
        ? matcher
        : Array.isArray(matcher)
          ? (s) => matcher.includes(s._tag)
          : (s) => s._tag === matcher
    try {
      if (check(state)) return Promise.resolve(state)
    } catch (error) {
      return Promise.reject(error)
    }
    return waitForStep(
      (record) => "state" in record.step && check(record.step.state),
      waitOptions,
    ).then((record) => ("state" in record.step ? record.step.state : state))
  }) as Actor<S, E, O>["waitFor"]

  const stop = () => {
    listeners.clear()
    // Preserve `queue[0]` as the active drain lock while dropping queued follow-up steps.
    if (queue.length > 1) queue.length = 1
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
    for (const controller of toAbort) controller.abort()
    for (const waiter of pendingWaiters) {
      waiter.cleanup?.()
      waiter.reject(new ActorStopped())
    }
  }

  return {
    get initial() {
      return getInitial()
    },
    get: () => state,
    send,
    can: (event, at) => fsm.can(at ?? state, event),
    subscribe,
    waitFor,
    waitForStep,
    stop,
  }
}
