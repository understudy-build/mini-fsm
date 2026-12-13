import { schedule, systemClock } from "./clock.ts"
import {
  compiledSymbol,
  dispatchOutput,
  keyChanged,
  matchesResetOn,
  resolveDelay,
  resolveDeps,
  toTagged,
  type CompiledMachine,
} from "./internal.ts"
import { match, type Tagged } from "./match.ts"
import {
  ActorStopped,
  StepLimit,
  type Actor,
  type ActorArgs,
  type EventInput,
  type ActorMachine,
  type ActorSettings,
  type InvokeScope,
  type Scope,
  type StepRecord,
  type Trigger,
} from "./types.ts"
import { reconcile, type Teardown } from "./work.ts"

const reportAsyncError = (error: unknown) => {
  queueMicrotask(() => {
    throw error
  })
}

const attempt = (errors: unknown[], action: () => void) => {
  try {
    action()
  } catch (error) {
    errors.push(error)
  }
}

const raise = (errors: unknown[]) => {
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, "Multiple actor callbacks failed")
}

const teardown = (): Teardown => ({ controllers: [], cleanups: [] })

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

/** Creation is inert. A start or subscription activates effects. Only stop is terminal. */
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
  return createActor(fsm, { ...options, restore: "now" })
}

// React and Svelte read the initial snapshot during SSR. Neither subscribes until
// the client takes over, even in a server environment that also provides window.
export const createActor = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  Public extends E = E,
>(
  fsm: ActorMachine<S, E, O, R, Public>,
  options: ActorSettings<S, E, O, R> & { restore: "now" | "subscribe" },
): Actor<S, E, O, Public> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const meta = (fsm as unknown as { readonly [compiledSymbol]?: CompiledMachine<S, E, O, R> })[
    compiledSymbol
  ]
  if (!meta) {
    throw new Error("Expected a Machine created by `machine()`")
  }
  const clock = options.clock ?? systemClock
  const maxSteps = options.maxSteps ?? 10_000
  if (maxSteps !== Infinity && (!Number.isSafeInteger(maxSteps) || maxSteps < 1)) {
    throw new RangeError("maxSteps must be a positive integer or Infinity")
  }
  const report = (error: unknown) => {
    try {
      if (options.onError) options.onError(error)
      else reportAsyncError(error)
    } catch (failure) {
      reportAsyncError(failure)
    }
  }
  const slot = options.slot
  const onStep = options.onStep
  const onOutput = options.onOutput
  const depsInput = options.deps
  let resolvedInitial: S | undefined
  const getInitial = (): S => {
    if (resolvedInitial === undefined) {
      const init = options.initial
      resolvedInitial = toTagged<S>(typeof init === "function" ? init() : (init ?? fsm.initial))
    }
    return resolvedInitial
  }

  let pendingSlot = options.restore === "subscribe" ? slot : undefined
  let state = (pendingSlot ? undefined : slot?.load()) ?? getInitial()
  const restore = () => {
    if (!pendingSlot || stopped) return
    state = pendingSlot.load() ?? state
    pendingSlot = undefined
  }
  let pinned = false
  // Invalidate all senders together before the first synchronous abort callback.
  let lifetime = 0
  let stopped = false
  let draining = false
  let effectsActive = false
  let activity: AbortController | "settled" | undefined
  let timer: TimerState
  const listeners = new Set<(state: S) => void>()
  const waiters = new Set<Waiter<S, E, O>>()
  const queue: Array<QueueItem<E>> = []
  const nodeFor = (s: S) => meta.states[s._tag]
  const observed = () => pinned || listeners.size > 0
  const active = (s: S) =>
    !stopped && (observed() || (effectsActive && nodeFor(s)?.detached === true))

  const detachTimer = (batch: Teardown) => {
    if (timer && timer !== "fired") {
      timer.token.cancelled = true
      batch.cleanups.push(timer.cancel)
    }
    timer = undefined
  }

  const detachActivity = (batch: Teardown) => {
    if (activity && activity !== "settled") batch.controllers.push(activity)
    activity = undefined
  }

  const release = (batch: Teardown, errors: unknown[]) => {
    for (const controller of batch.controllers) attempt(errors, () => controller.abort())
    for (const dispose of batch.cleanups)
      attempt(errors, () => {
        const result = dispose()
        if (result) void result.catch(report)
      })
  }

  const deliver = (controller: AbortController, input: EventInput<E>) => {
    if (stopped || controller.signal.aborted) return
    try {
      enqueue({ _tag: "event", event: toTagged(input) }, () => controller.signal.aborted)
    } catch (error) {
      // A listener or handler bug must not reach the activity's catch handler.
      report(error)
    }
  }

  const invokeScope = (controller: AbortController): InvokeScope<R> => {
    const deps = resolveDeps(depsInput)
    const { signal } = controller
    // The dependency type and its presence are checked by ActorArgs.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (deps === undefined ? { signal } : { signal, deps }) as InvokeScope<R>
  }

  const effectScope = (controller: AbortController): Scope<E, R> => {
    const owner = lifetime
    // Runs add a sender to the same conditional dependency shape as invokes.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return {
      ...invokeScope(controller),
      send: (input) => {
        if (lifetime === owner) deliver(controller, input)
      },
    } as Scope<E, R>
  }

  const work =
    meta.work || meta.scopedEffects.length
      ? reconcile(meta, {
          clock,
          report,
          send: deliver,
          scope: effectScope,
          invoke: invokeScope,
        })
      : undefined

  // Detach every handle before the first abort, since callbacks may subscribe again.
  const teardownAll = (errors: unknown[]) => {
    const batch = teardown()
    effectsActive = false
    lifetime++
    detachTimer(batch)
    detachActivity(batch)
    work?.stop(batch)
    release(batch, errors)
  }

  const cleanupIdle = () => {
    if (!effectsActive || active(state)) return
    const errors: unknown[] = []
    teardownAll(errors)
    raise(errors)
  }

  const startActivity = () => {
    const node = nodeFor(state)
    if (!node?.invoke && !node?.effect) return
    const controller = new AbortController()
    const isAborted = () => controller.signal.aborted
    activity = controller
    if (node.invoke) {
      const inv = node.invoke
      const scope = invokeScope(controller)
      const settle = (trigger: Trigger<E>) => {
        if (stopped || controller.signal.aborted) return
        if (activity === controller) activity = "settled"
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
    void fsm.effect(state, effectScope(controller)).catch(report)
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

  const prepare = (next: S, batch: Teardown) => {
    const after = nodeFor(next)?.after
    const delay = after && resolveDelay(after, next)
    work?.plan(next, batch)
    return { delay }
  }

  const ensureStarted = (errors: unknown[], plan?: ReturnType<typeof prepare>) => {
    // Cleanup may remove the final subscriber while the old detached state is
    // still visible. Check ownership again against the committed state.
    if (!active(state)) {
      if (effectsActive) teardownAll(errors)
      return
    }
    // A failed activation rolls back. After a commit, finish independent
    // work and queued events before reporting scheduling errors.
    const committed = plan !== undefined
    if (!plan) {
      if (effectsActive) return
      plan = prepare(state, teardown())
    } else if (!effectsActive) {
      // A listener can unsubscribe and subscribe again during the commit.
      work?.plan(state, teardown())
    }
    effectsActive = true
    if (activity === undefined) startActivity()
    if (!effectsActive) return
    work?.startScopes(state)
    if (!effectsActive) return
    const { delay } = plan
    if (timer === undefined && delay !== undefined) {
      if (committed) attempt(errors, () => startTimer(delay))
      else startTimer(delay)
    }
    if (effectsActive) work?.start(committed ? errors : undefined)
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

  const runStep = (trigger: Trigger<E>, errors: unknown[]) => {
    if (trigger._tag === "after") timer = "fired"
    const pendingWaiters = [...waiters]
    const prev = state
    const result = match(trigger, {
      event: ({ event }) => fsm.transition(prev, event),
      done: ({ result: value }) => fsm.done(prev, value),
      fail: ({ error }) => fsm.fail(prev, error),
      after: () => fsm.after(prev),
    })
    const record: StepRecord<S, E, O> = { prev, trigger, step: result }
    let plan: ReturnType<typeof prepare> | undefined
    let pending: Array<(state: S) => void> = []
    if ("state" in result) {
      const next = result.state
      if (active(next)) {
        const batch = teardown()
        const node = nodeFor(prev)
        const restart = next._tag !== prev._tag || trigger._tag !== "event"
        const resetActivity =
          restart ||
          matchesResetOn(node?.invoke?.resetOn, trigger.event._tag) ||
          keyChanged(node?.invoke?.key, prev, next) ||
          matchesResetOn(node?.effect?.resetOn, trigger.event._tag) ||
          keyChanged(node?.effect?.key, prev, next)
        const resetTimer =
          restart ||
          matchesResetOn(node?.after?.resetOn, trigger.event._tag) ||
          keyChanged(node?.after?.key, prev, next)
        plan = prepare(next, batch)
        if (resetActivity) detachActivity(batch)
        if (resetTimer || plan.delay === undefined) detachTimer(batch)
        release(batch, errors)
      } else if (effectsActive) teardownAll(errors)
      if (stopped) return

      state = next
      pending = [...listeners]
      if (slot) attempt(errors, () => slot.save(next))
    }
    if (!stopped && onStep) attempt(errors, () => onStep(record))
    for (const listener of pending) {
      if (stopped) return
      if (listeners.has(listener)) attempt(errors, () => listener(state))
    }
    if (onOutput && "outputs" in result) {
      for (const output of result.outputs) {
        if (stopped) return
        attempt(errors, () => dispatchOutput(onOutput, output, { subscribed: listeners.size > 0 }))
      }
    }
    if (!stopped) notifyWaiters(pendingWaiters, record)
    if (!stopped) ensureStarted(errors, plan)
  }

  // Startup shares the same drain as normal transitions. A synchronous send waits
  // until the activity has handed back its cleanup and all siblings have started.
  const drain = (errors: unknown[]) => {
    if (draining || stopped) return
    draining = true
    let steps = 0
    const charge = (trigger: string) => {
      if (++steps > maxSteps) throw new StepLimit(maxSteps, { state: state._tag, trigger })
    }
    // A startup callback may replace the last subscriber. Its nested drain is
    // locked, so finish the new activation before processing the next input.
    const resume = () => {
      for (;;) {
        if (effectsActive || !active(state)) return
        charge("start")
        ensureStarted(errors)
      }
    }
    try {
      if (!queue.length) {
        ensureStarted(errors)
        resume()
      }
      for (let cursor = 0; cursor < queue.length; cursor++) {
        const { trigger: next, stale } = queue[cursor]!
        if (stale?.()) continue
        charge(next._tag === "event" ? next.event._tag : next._tag)
        runStep(next, errors)
        resume()
      }
    } catch (error) {
      errors.push(error)
    } finally {
      draining = false
      queue.length = 0
    }
  }

  const enqueue = (trigger: Trigger<E>, stale?: () => boolean) => {
    if (stopped) return
    queue.push(stale ? { trigger, stale } : { trigger })
    if (draining) return
    const errors: unknown[] = []
    drain(errors)
    raise(errors)
  }

  const send = (input: EventInput<Public>) => {
    restore()
    enqueue({ _tag: "event", event: toTagged<Public>(input) })
  }

  const activate = (undo: () => void, initial?: (state: S) => void) => {
    const wasActive = effectsActive
    // Collect rollback failures before aggregating. An observer's own
    // AggregateError is one failure and must keep its identity.
    const errors: unknown[] = []
    attempt(errors, () => {
      restore()
      initial?.(state)
    })
    if (!errors.length) drain(errors)
    if (!errors.length) return
    undo()
    if (!wasActive && !observed() && effectsActive) teardownAll(errors)
    raise(errors)
  }

  const subscribe = (listener: (state: S) => void) => {
    if (stopped) {
      listener(state)
      return () => {}
    }
    const entry = (next: S) => listener(next)
    listeners.add(entry)
    activate(() => listeners.delete(entry), entry)
    return () => {
      if (listeners.delete(entry)) cleanupIdle()
    }
  }

  const waitForStep = ((
    predicate: (record: StepRecord<S, E, O>) => boolean,
    waitOptions?: { readonly signal?: AbortSignal },
  ): Promise<StepRecord<S, E, O>> => {
    if (stopped) return Promise.reject(new ActorStopped())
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
    if (stopped) return
    stopped = true
    pinned = false
    listeners.clear()
    queue.length = 0
    const pending = [...waiters]
    waiters.clear()
    const errors: unknown[] = []
    teardownAll(errors)
    for (const waiter of pending) {
      if (waiter.cleanup) attempt(errors, waiter.cleanup)
      waiter.reject(new ActorStopped())
    }
    raise(errors)
  }

  // The matcher overloads narrow the state for a tag, a tag list, or a type guard.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const waitFor = (async (
    matcher: S["_tag"] | ReadonlyArray<S["_tag"]> | ((state: S) => boolean),
    waitOptions?: { readonly signal?: AbortSignal },
  ): Promise<S> => {
    if (stopped) throw new ActorStopped()
    waitOptions?.signal?.throwIfAborted()
    restore()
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
    get stopped() {
      return stopped
    },
    start: () => {
      if (!stopped && !pinned) {
        pinned = true
        activate(() => {
          pinned = false
        })
      }
      return running
    },
    get initial() {
      return getInitial()
    },
    get: () => state,
    send,
    can: (event, at) => !stopped && fsm.can(at ?? state, toTagged<Public>(event)),
    subscribe,
    waitFor,
    waitForStep,
    stop,
  }
  return running
}
