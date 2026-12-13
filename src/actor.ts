import { compiledSymbol, dispatchOutput, attempt, raise, toTagged } from "./internal.ts"
import type { Bind, Plan } from "./lifetime.ts"
import { match, type Tagged } from "./match.ts"
import {
  ActorStopped,
  StepLimit,
  type Actor,
  type ActorArgs,
  type EventInput,
  type ActorMachine,
  type ActorSettings,
  type StepRecord,
  type Trigger,
} from "./types.ts"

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
  const bind = (fsm as unknown as { readonly [compiledSymbol]?: Bind<S, E, O, R> | null })[
    compiledSymbol
  ]
  if (bind === undefined) {
    throw new Error("Expected a Machine created by `machine()`")
  }
  const maxSteps = options.maxSteps ?? 10_000
  if (maxSteps !== Infinity && (!Number.isSafeInteger(maxSteps) || maxSteps < 1)) {
    throw new RangeError("maxSteps must be a positive integer or Infinity")
  }
  const slot = options.slot
  const onStep = options.onStep
  const onOutput = options.onOutput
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
  let stopped = false
  let draining = false
  const listeners = new Set<(state: S) => void>()
  const waiters = new Set<Waiter<S, E, O>>()
  const queue: Array<QueueItem<E>> = []
  const observed = () => pinned || listeners.size > 0
  const lifetime = bind?.({
    fsm,
    options,
    get: () => state,
    observed,
    stopped: () => stopped,
    enqueue,
  })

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
    if (trigger._tag === "after") lifetime?.fired()
    const pendingWaiters = [...waiters]
    const prev = state
    const result = match(trigger, {
      event: ({ event }) => fsm.transition(prev, event),
      done: ({ result: value }) => fsm.done(prev, value),
      fail: ({ error }) => fsm.fail(prev, error),
      after: () => fsm.after(prev),
    })
    const record: StepRecord<S, E, O> = { prev, trigger, step: result }
    let plan: Plan | undefined
    let pending: Array<(state: S) => void> = []
    if ("state" in result) {
      const next = result.state
      plan = lifetime?.commit(next, { trigger, errors })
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
    if (!stopped) lifetime?.start(errors, plan)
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
        if (!lifetime || lifetime.active || stopped || !observed()) return
        charge("start")
        lifetime.start(errors)
      }
    }
    try {
      if (!queue.length) {
        lifetime?.start(errors)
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

  function enqueue(trigger: Trigger<E>, stale?: () => boolean) {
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
    const wasActive = lifetime?.active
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
    if (!wasActive && !observed() && lifetime?.active) lifetime.stop(errors)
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
      if (listeners.delete(entry)) lifetime?.idle()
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
    lifetime?.stop(errors)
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
