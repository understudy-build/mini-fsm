import { attempt, raise, type Change, type CompiledMachine } from "./internal.ts"
import type { Tagged } from "./match.ts"
import type { Teardown } from "./registry.ts"
import type { ActorMachine, ActorSettings, Trigger } from "./types.ts"

const reportAsyncError = (error: unknown) => {
  queueMicrotask(() => {
    throw error
  })
}

type Environment<S extends Tagged, E extends Tagged, O extends Tagged, R> = {
  fsm: Pick<ActorMachine<S, E, O, R, E>, "effect">
  options: ActorSettings<S, E, O, R>
  get: () => S
  observed: () => boolean
  stopped: () => boolean
  enqueue: (trigger: Trigger<E>, stale?: () => boolean) => void
}

export type Context<S extends Tagged, E extends Tagged, O extends Tagged, R> = Pick<
  Environment<S, E, O, R>,
  "fsm" | "options"
> &
  Omit<CompiledMachine<S, E, O, R>, "features"> & {
    publish: (trigger: Trigger<E>, stale: () => boolean) => void
    generation: () => number
    report: (error: unknown) => void
  }

type Detach = (batch: Teardown) => void

export type Resource<S> = {
  // Compute keys and deadlines before changing any live resource.
  plan: (next: S, change?: Change<S>) => Detach | undefined
  start: (state: S, errors?: unknown[]) => void
  stop: Detach
}

type Lifetime<S, E extends Tagged> = {
  readonly active: boolean
  commit: (next: S, step: { trigger: Trigger<E>; errors: unknown[] }) => number | undefined
  start: (errors: unknown[], prepared?: number) => void
  idle: () => void
  stop: (errors: unknown[]) => void
}

export type Bind<S extends Tagged, E extends Tagged, O extends Tagged, R> = (
  environment: Environment<S, E, O, R>,
) => Lifetime<S, E>

export const createLifetime = <S extends Tagged, E extends Tagged, O extends Tagged, R>(
  meta: CompiledMachine<S, E, O, R>,
  { fsm, options, get, observed, stopped, enqueue }: Environment<S, E, O, R>,
): Lifetime<S, E> => {
  const report = (error: unknown) => {
    try {
      if (options.onError) options.onError(error)
      else reportAsyncError(error)
    } catch (failure) {
      reportAsyncError(failure)
    }
  }
  let generation = 0
  let effectsActive = false
  const active = (s: S) =>
    !stopped() && (observed() || (effectsActive && meta.states[s._tag]?.detached === true))
  const context: Context<S, E, O, R> = {
    ...meta,
    fsm,
    options,
    report,
    generation: () => generation,
    publish: (trigger, stale) => {
      if (stopped() || stale()) return
      try {
        enqueue(trigger, stale)
      } catch (error) {
        // Observer errors are not failures of the underlying request or stream.
        report(error)
      }
    },
  }
  const { invoke, effect, after, work } = meta.features
  // Declaration order never changes startup order.
  const resources: Resource<S>[] = []
  for (const feature of [invoke, effect, after, work]) {
    if (feature) resources.push(feature.bind(context))
  }

  const release = (changes: readonly (Detach | undefined)[], errors: unknown[]) => {
    const batch: Teardown = { controllers: [], cleanups: [] }
    for (const detach of changes) detach?.(batch)
    for (const controller of batch.controllers) attempt(errors, () => controller.abort())
    for (const dispose of batch.cleanups)
      attempt(errors, () => {
        const result = dispose()
        if (result) void result.catch(report)
      })
  }

  const teardownAll = (errors: unknown[]) => {
    effectsActive = false
    generation++
    release(
      resources.map((resource) => resource.stop),
      errors,
    )
  }

  const cleanupIdle = () => {
    if (!effectsActive || active(get())) return
    const errors: unknown[] = []
    teardownAll(errors)
    raise(errors)
  }

  const commit = (next: S, { trigger, errors }: { trigger: Trigger<E>; errors: unknown[] }) => {
    if (!active(next)) {
      if (effectsActive) teardownAll(errors)
      return
    }
    const prepared = generation
    const prev = get()
    const change =
      next._tag === prev._tag && trigger._tag === "event"
        ? { prev, next, event: trigger.event._tag }
        : undefined
    release(
      resources.map((resource) => resource.plan(next, change)),
      errors,
    )
    return prepared
  }

  const start = (errors: unknown[], prepared?: number) => {
    const state = get()
    // Cleanup can remove the last subscriber before a detached state finishes exiting.
    if (!active(state)) {
      if (effectsActive) teardownAll(errors)
      return
    }
    const committed = prepared !== undefined
    if (!effectsActive) {
      // A subscriber may send before startup, or unmount and remount during delivery.
      // Reuse the commit's plan unless teardown invalidated it.
      if (prepared !== generation) {
        release(
          resources.map((resource) => resource.plan(state)),
          errors,
        )
      }
      effectsActive = true
    } else if (!committed) return
    // A failed activation rolls back. After a commit, finish independent jobs first.
    for (const resource of resources) {
      if (!effectsActive) return
      resource.start(state, committed ? errors : undefined)
    }
  }
  return {
    get active() {
      return effectsActive
    },
    commit,
    start,
    idle: cleanupIdle,
    stop: teardownAll,
  }
}
