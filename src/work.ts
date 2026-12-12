import { isTime, schedule } from "./clock.ts"
import type { Tagged } from "./match.ts"
import type { Alarm, Cleanup, Clock, Scope, Start, Work, WorkKey } from "./types.ts"

type Job<E extends Tagged, R> =
  | { readonly kind: "run" | "task"; readonly start: Start<E, R> }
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
        add(key, {
          kind: "task",
          start: async (scope) => {
            let value
            try {
              value = await request.run(scope)
            } catch (error) {
              if (!scope.signal.aborted) scope.send(request.fail(error))
              return
            }
            if (!scope.signal.aborted) scope.send(request.done(value))
          },
        }),
    })
  } finally {
    open = false
  }
  return next
}

// A plan is built in full before any resource is released. Iteration order decides startup
// order. Handles, never keys alone, own callbacks across removal and reinsertion.
export const reconcile = <S extends Tagged, E extends Tagged, R>(
  describe: (state: S, work: Work<E, R>) => void,
  {
    clock,
    scope,
    send,
    report,
  }: {
    clock: Clock
    send: (controller: AbortController, event: Alarm<E>["event"]) => void
    scope: (controller: AbortController) => Scope<E, R>
    report: (error: unknown) => void
  },
) => {
  const live = new Map<WorkKey, Handle<E>>()
  let planned: S | undefined
  let jobs = new Map<WorkKey, Job<E, R>>()

  const cleanup = (dispose: Cleanup) => {
    try {
      const result = dispose()
      if (result) void result.catch(report)
    } catch (error) {
      report(error)
    }
  }

  const release = (removed: Array<Handle<E>>) => {
    for (const handle of removed) handle.controller.abort()
    for (const handle of removed) {
      if (handle.cleanup) cleanup(handle.cleanup)
    }
  }

  const plan = (state: S) => {
    if (planned === state) return
    const next = collect(state, describe)
    const removed: Array<Handle<E>> = []
    for (const [key, handle] of live) {
      const job = next.get(key)
      if (job && retained(handle.identity, job)) {
        // Keep the deadline, but deliver the event described by the latest snapshot.
        if (job.kind === "after") handle.identity = job.alarm
        next.delete(key)
        continue
      }
      live.delete(key)
      removed.push(handle)
    }
    planned = state
    jobs = next
    release(removed)
  }

  const start = () => {
    // A synchronous send can return to the same state object with a different plan.
    const pending = jobs
    for (const [key, job] of pending) {
      if (jobs !== pending) return
      pending.delete(key)
      const controller = new AbortController()
      const handle: Handle<E> = {
        controller,
        identity: job.kind === "after" ? job.alarm : job.kind,
      }
      live.set(key, handle)
      const attach = (dispose: Cleanup | void) => {
        if (!dispose) return
        if (controller.signal.aborted) cleanup(dispose)
        else handle.cleanup = dispose
      }
      const fail = (error: unknown) => {
        if (!controller.signal.aborted) report(error)
      }
      try {
        if (job.kind !== "after") {
          const result = job.start({ ...scope(controller), clock })
          if (typeof result === "function") attach(result)
          else if (result) void result.then(attach, fail)
        } else {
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
      } catch (error) {
        fail(error)
      }
    }
  }

  const stop = () => {
    planned = undefined
    jobs.clear()
    const removed = [...live.values()]
    live.clear()
    release(removed)
  }

  return { plan, start, stop }
}
