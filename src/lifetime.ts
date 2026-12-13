import { schedule, systemClock } from "./clock.ts"
import {
  attempt,
  resets,
  raise,
  resolveDelay,
  resolveDeps,
  toTagged,
  type CompiledMachine,
} from "./internal.ts"
import type { Tagged } from "./match.ts"
import { reconcile, type Teardown } from "./reconcile.ts"
import type {
  ActorMachine,
  ActorSettings,
  EventInput,
  InvokeScope,
  Scope,
  Trigger,
} from "./types.ts"

const reportAsyncError = (error: unknown) => {
  queueMicrotask(() => {
    throw error
  })
}

const teardown = (): Teardown => ({ controllers: [], cleanups: [] })

type TimerState =
  | undefined
  | "fired"
  | { readonly cancel: () => void; readonly token: { cancelled: boolean } }

type Environment<S extends Tagged, E extends Tagged, O extends Tagged, R> = {
  fsm: Pick<ActorMachine<S, E, O, R, E>, "effect">
  options: ActorSettings<S, E, O, R>
  get: () => S
  observed: () => boolean
  stopped: () => boolean
  enqueue: (trigger: Trigger<E>, stale?: () => boolean) => void
}

export type Plan = { readonly delay: number | undefined }

type Lifetime<S, E extends Tagged> = {
  readonly active: boolean
  commit: (next: S, step: { trigger: Trigger<E>; errors: unknown[] }) => Plan | undefined
  start: (errors: unknown[], plan?: Plan) => void
  idle: () => void
  stop: (errors: unknown[]) => void
  fired: () => void
}

export type Bind<S extends Tagged, E extends Tagged, O extends Tagged, R> = (
  environment: Environment<S, E, O, R>,
) => Lifetime<S, E>

export const createLifetime = <S extends Tagged, E extends Tagged, O extends Tagged, R>(
  meta: CompiledMachine<S, E, O, R>,
  { fsm, options, get, observed, stopped, enqueue }: Environment<S, E, O, R>,
): Lifetime<S, E> => {
  const clock = options.clock ?? systemClock
  const report = (error: unknown) => {
    try {
      if (options.onError) options.onError(error)
      else reportAsyncError(error)
    } catch (failure) {
      reportAsyncError(failure)
    }
  }
  const depsInput = options.deps
  // Invalidate all senders together before the first synchronous abort callback.
  let generation = 0
  let effectsActive = false
  let activity: AbortController | "settled" | undefined
  let timer: TimerState
  const nodeFor = (s: S) => meta.states[s._tag]
  const active = (s: S) =>
    !stopped() && (observed() || (effectsActive && nodeFor(s)?.detached === true))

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
    if (stopped() || controller.signal.aborted) return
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
    const owner = generation
    // Runs add a sender to the same conditional dependency shape as invokes.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return {
      ...invokeScope(controller),
      send: (input) => {
        if (generation === owner) deliver(controller, input)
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
    generation++
    detachTimer(batch)
    detachActivity(batch)
    work?.stop(batch)
    release(batch, errors)
  }

  const cleanupIdle = () => {
    if (!effectsActive || active(get())) return
    const errors: unknown[] = []
    teardownAll(errors)
    raise(errors)
  }

  const startActivity = (state: S) => {
    const node = nodeFor(state)
    if (!node?.invoke && !node?.effect) return
    const controller = new AbortController()
    const isAborted = () => controller.signal.aborted
    activity = controller
    if (node.invoke) {
      const inv = node.invoke
      const scope = invokeScope(controller)
      const settle = (trigger: Trigger<E>) => {
        if (stopped() || controller.signal.aborted) return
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

  const ensureStarted = (errors: unknown[], plan?: Plan) => {
    const state = get()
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
    if (activity === undefined) startActivity(state)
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

  const commit = (next: S, { trigger, errors }: { trigger: Trigger<E>; errors: unknown[] }) => {
    const prev = get()
    if (active(next)) {
      const batch = teardown()
      const node = nodeFor(prev)
      const change =
        next._tag === prev._tag && trigger._tag === "event"
          ? { prev, next, event: trigger.event._tag }
          : undefined
      const resetActivity = !change || resets(node?.invoke ?? node?.effect, change)
      const resetTimer = !change || resets(node?.after, change)
      const plan = prepare(next, batch)
      if (resetActivity) detachActivity(batch)
      if (resetTimer || plan.delay === undefined) detachTimer(batch)
      release(batch, errors)
      return plan
    } else if (effectsActive) teardownAll(errors)
  }

  return {
    get active() {
      return effectsActive
    },
    commit,
    start: ensureStarted,
    idle: cleanupIdle,
    stop: teardownAll,
    fired: () => {
      timer = "fired"
    },
  }
}
