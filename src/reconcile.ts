import { isTime, schedule } from "./clock.ts"
import { inFrom, keyChanged, runActivity, type LooseScopedEffect } from "./internal.ts"
import type { Tagged } from "./match.ts"
import type { Alarm, Cleanup, Clock, InvokeScope, Scope, Start, Work, WorkKey } from "./types.ts"

export type Teardown = { controllers: AbortController[]; cleanups: Cleanup[] }

type Request<E extends Tagged, R> = Parameters<Work<E, R>["task"]>[1]

type Job<E extends Tagged, R> =
  | { readonly kind: "run"; readonly start: Start<E, R> }
  | { readonly kind: "task"; readonly request: Request<E, R> }
  | { readonly kind: "after"; readonly alarm: Alarm<E> }

// Keep only identity and teardown. Retaining past start closures would pin old snapshots.
type Handle<E extends Tagged> = {
  identity: "run" | "task" | Alarm<E>
  readonly controller: AbortController
  cleanup?: Cleanup
}

const retained = <E extends Tagged, R>(previous: Handle<E>["identity"], next: Job<E, R>) =>
  next.kind === "after"
    ? typeof previous !== "string" && previous.at === next.alarm.at && previous.ms === next.alarm.ms
    : previous === next.kind

export const collect = <S extends Tagged, E extends Tagged, R>(
  state: S,
  describe: (state: S, work: Work<E, R>) => void,
): Map<WorkKey, Job<E, R>> => {
  const next = new Map<WorkKey, Job<E, R>>()
  let open = true
  const add = (key: WorkKey, job: Job<E, R>): undefined => {
    if (!open) throw new Error("Declare work synchronously inside work()")
    if (next.has(key)) throw new Error(`Duplicate work key "${key}" in "${state._tag}"`)
    if (typeof key !== "string" && !Number.isFinite(key)) {
      throw new TypeError(`Expected a string or finite number as work key in "${state._tag}"`)
    }
    if (job.kind === "after") {
      const { ms, at } = job.alarm
      const valid = at === undefined ? isTime(ms) && ms >= 0 : ms === undefined && isTime(at)
      if (!valid) {
        throw new RangeError(`Invalid timer for work "${key}" in "${state._tag}"`)
      }
    }
    next.set(key, job)
  }
  try {
    describe(state, {
      run: (key, start) => add(key, { kind: "run", start }),
      after: (key, alarm) => add(key, { kind: "after", alarm }),
      task: (key, request) =>
        // The result type is private to this pair of run and done callbacks.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        add(key, { kind: "task", request: request as Request<E, R> }),
    })
  } finally {
    open = false
  }
  return next
}

const perform = async <E extends Tagged, R>(
  request: Request<E, R>,
  { scope, send }: { scope: InvokeScope<R>; send: Scope<E, R>["send"] },
) => {
  let value
  try {
    value = await request.run(scope)
  } catch (error) {
    if (!scope.signal.aborted) send(request.fail(error))
    return
  }
  if (!scope.signal.aborted) send(request.done(value))
}

// Scoped effects use their compiled entry as a private key. A caller can use the same
// name for a timer or stream without colliding or exposing scoped effects in alarms().
export const reconcile = <S extends Tagged, E extends Tagged, R>(
  {
    work,
    scopedEffects,
  }: {
    work: ((state: S, work: Work<E, R>) => void) | undefined
    scopedEffects: readonly LooseScopedEffect<S, E, R>[]
  },
  {
    clock,
    scope,
    invoke,
    send,
    report,
  }: {
    clock: Clock
    send: (controller: AbortController, event: Alarm<E>["event"]) => void
    scope: (controller: AbortController) => Scope<E, R>
    invoke: (controller: AbortController) => InvokeScope<R>
    report: (error: unknown) => void
  },
) => {
  type Key = WorkKey | LooseScopedEffect<S, E, R>
  const live = new Map<Key, Handle<E>>()
  let planned: S | undefined
  let jobs = new Map<WorkKey, Job<E, R>>()

  const open = (key: Key, identity: Handle<E>["identity"]): Handle<E> => {
    const handle = { controller: new AbortController(), identity }
    live.set(key, handle)
    return handle
  }

  const detach = (key: Key, release: Teardown) => {
    const handle = live.get(key)!
    live.delete(key)
    release.controllers.push(handle.controller)
    if (handle.cleanup) release.cleanups.push(handle.cleanup)
  }

  const plan = (state: S, release: Teardown) => {
    if (planned === state) return
    const next = work ? collect(state, work) : jobs
    for (const [key, handle] of live) {
      if (typeof key === "object") {
        if (!inFrom(key.from, state._tag) || (planned && keyChanged(key.key, planned, state)))
          detach(key, release)
        continue
      }
      const job = next.get(key)
      if (job && retained(handle.identity, job)) {
        if (job.kind === "after") handle.identity = job.alarm
        next.delete(key)
      } else detach(key, release)
    }
    planned = state
    jobs = next
  }

  const startScopes = (state: S) => {
    for (const entry of scopedEffects) {
      if (planned !== state) return
      if (live.has(entry) || !inFrom(entry.from, state._tag)) continue
      const { controller } = open(entry, "run")
      void runActivity(entry.start, entry.catch, state, scope(controller)).catch(report)
    }
  }

  const start = (errors?: unknown[]) => {
    for (const [key, job] of jobs) {
      const handle = open(key, job.kind === "after" ? job.alarm : job.kind)
      const { controller } = handle
      const attach = (dispose: Cleanup | void) => {
        if (!dispose) return
        if (!controller.signal.aborted) handle.cleanup = dispose
        else void Promise.resolve(dispose()).catch(report)
      }
      try {
        switch (job.kind) {
          case "run": {
            const result = job.start({ ...scope(controller), clock })
            if (typeof result === "function") attach(result)
            else if (result)
              void result
                .then(attach, (error) => {
                  if (!controller.signal.aborted) report(error)
                })
                .catch(report)
            break
          }
          case "task":
            void perform(job.request, {
              scope: invoke(controller),
              send: (event) => send(controller, event),
            }).catch(report)
            break
          case "after": {
            const { alarm } = job
            const ms = alarm.at === undefined ? alarm.ms : Math.max(0, alarm.at - clock.now())
            attach(
              schedule(clock, {
                ms,
                fire: () => {
                  if (live.get(key) === handle && typeof handle.identity !== "string")
                    send(controller, handle.identity.event)
                },
              }),
            )
          }
        }
      } catch (error) {
        if (job.kind === "after") {
          // Leave only the failed deadline pending. A same-object update
          // reuses this plan, including the original scoped effect keys.
          live.delete(key)
          if (!errors) throw error
          errors.push(error)
          continue
        }
        report(error)
      }
      jobs.delete(key)
    }
  }

  const stop = (release: Teardown) => {
    planned = undefined
    jobs.clear()
    for (const key of live.keys()) detach(key, release)
  }

  return { plan, startScopes, start, stop }
}
