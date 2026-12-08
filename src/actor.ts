import {
  compiledSymbol,
  dispatchOutput,
  keyChanged,
  resolveDelay,
  resolveDeps,
  toEvent,
  type CompiledMachine,
  type CompiledNode,
} from "./internal.ts"
import { match, type Tagged } from "./match.ts"
import type { Actor, ActorArgs, EventInput, Machine, Scope, Trigger } from "./types.ts"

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
): Actor<S, E> => {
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
      resolvedInitial = typeof init === "function" ? init() : (init ?? fsm.initial)
    }
    return resolvedInitial
  }

  let state = slot?.load() ?? getInitial()
  let activity: ActivityState
  let timer: TimerState
  const listeners = new Set<(state: S) => void>()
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
    activity.controller.abort()
    activity = undefined
  }

  const startActivity = () => {
    const node = nodeFor(state)
    if (!node?.invoke && !node?.run) return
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
    const sendFromRun = (input: EventInput<E>) => {
      if (controller.signal.aborted) return
      try {
        enqueue({ _tag: "event", event: toEvent(input) }, isAborted)
      } catch (error) {
        // A listener or handler bug is not the activity failing: report it instead of reaching `catch`.
        reportAsyncError(error)
      }
    }
    // `deps` is present iff `R` is declared on the machine, matching `Scope<E, R>`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const scope = (
      deps !== undefined
        ? { deps, send: sendFromRun, signal: controller.signal }
        : { send: sendFromRun, signal: controller.signal }
    ) as Scope<E, R>
    void fsm.run(state, scope)
  }

  const startTimer = () => {
    if (listeners.size === 0) return
    const after = nodeFor(state)?.after
    if (!after) return
    const ms = resolveDelay(after, state)
    if (ms === undefined) return
    const token = { cancelled: false }
    timer = {
      id: setTimeout(() => {
        if (token.cancelled) return
        timer = "fired"
        enqueue({ _tag: "after", ms }, () => token.cancelled)
      }, ms),
      token,
    }
  }

  const ensureStarted = () => {
    if (listeners.size === 0) return
    if (activity === undefined) startActivity()
    // Re-check: a synchronous `run` or `invoke.run` may unsubscribe the last listener or stop the actor.
    if (listeners.size === 0) return
    if (timer === undefined) startTimer()
  }

  // Leave, commit, save, observe, notify, run outputs, then start: listeners never see a state
  // its activity has not settled into, outputs see the committed state, and an activity never
  // starts for a state listeners have not seen. A refused step only runs `onStep` and `onOutput`.
  const runStep = (trigger: Trigger<E>) => {
    const prev = state
    const prevNode = nodeFor(prev)
    const result = match(trigger, {
      event: ({ event }) => fsm.transition(prev, event),
      done: ({ result: value }) => fsm.done(prev, value),
      fail: ({ error }) => fsm.fail(prev, error),
      after: () => fsm.after(prev),
    })

    if (result._tag === "ignored") {
      onStep?.({ prev, trigger, step: result })
      return
    }

    if (result._tag === "refused") {
      onStep?.({ prev, trigger, step: result })
      if (onOutput) {
        for (const output of result.outputs) dispatchOutput(onOutput, output)
      }
      return
    }

    const next = result.state
    if (next._tag !== prev._tag || trigger._tag !== "event") {
      leaveActivity(true)
      clearTimer()
    } else {
      const restarted = Boolean(prevNode?.restart?.includes(trigger.event._tag))
      if (restarted || keyChanged(prevNode?.invoke?.key, prev, next)) {
        leaveActivity(true)
      }
      if (
        restarted ||
        (prevNode?.after &&
          (keyChanged(prevNode.after.key, prev, next) ||
            resolveDelay(prevNode.after, next) === undefined))
      ) {
        clearTimer()
      }
    }

    try {
      state = next
      slot?.save(state)
      onStep?.({ prev, trigger, step: result })
      for (const listener of listeners) listener(state)
      if (onOutput) {
        for (const output of result.outputs) dispatchOutput(onOutput, output)
      }
    } finally {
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

  const send = (input: EventInput<E>) => enqueue({ _tag: "event", event: toEvent(input) })

  const subscribe = (listener: (state: S) => void) => {
    const entry = (next: S) => listener(next)
    // Call first: a throwing listener is never added, and it sees the state its activity starts from.
    entry(state)
    listeners.add(entry)
    // A step in progress starts the activity/timer itself, once its listeners and outputs have run.
    if (queue.length === 0) ensureStarted()
    return () => {
      listeners.delete(entry)
      if (listeners.size === 0) {
        clearTimer()
        leaveActivity(false)
      }
    }
  }

  const stop = () => {
    listeners.clear()
    clearTimer()
    leaveActivity(true)
  }

  return {
    get initial() {
      return getInitial()
    },
    get: () => state,
    send,
    can: (event, at) => fsm.can(at ?? state, event),
    subscribe,
    stop,
  }
}
