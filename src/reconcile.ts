import { isTime, schedule, systemClock } from "./clock.ts"
import { toTagged } from "./internal.ts"
import type { Context, Resource } from "./lifetime.ts"
import type { Tagged } from "./match.ts"
import { registry, type Teardown } from "./registry.ts"
import { sender, requestScope } from "./scope.ts"
import type { Alarm, Cleanup, InvokeScope, Scope, Start, Work, WorkKey } from "./types.ts"

type Request<E extends Tagged, R> = Parameters<Work<E, R>["task"]>[1]

type Job<E extends Tagged, R> =
  | { readonly kind: "run"; readonly start: Start<E, R> }
  | { readonly kind: "task"; readonly request: Request<E, R> }
  | { readonly kind: "after"; readonly alarm: Alarm<E> }

type Identity<E extends Tagged> = "run" | "task" | Alarm<E>

const retained = <E extends Tagged, R>(previous: Identity<E>, next: Job<E, R>) =>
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

const bind = <S extends Tagged, E extends Tagged, O extends Tagged, R>(
  context: Context<S, E, O, R>,
): Resource<S> => {
  const { work, options, report } = context
  const clock = options.clock ?? systemClock
  const scope = sender(context)
  const { live, open, detach, stop: detachAll } = registry<WorkKey, Identity<E>>()
  let planned: S | undefined
  let jobs = new Map<WorkKey, Job<E, R>>()

  const plan: Resource<S>["plan"] = (state) => {
    if (!work || planned === state) return
    const next = collect(state, work)
    return (release) => {
      for (const [key, handle] of live) {
        const job = next.get(key)
        if (job && retained(handle.identity, job)) {
          if (job.kind === "after") handle.identity = job.alarm
          next.delete(key)
        } else detach(key, release)
      }
      planned = state
      jobs = next
    }
  }

  const start = (_state: S, errors?: unknown[]) => {
    for (const [key, job] of jobs) {
      const handle = open(key, job.kind === "after" ? job.alarm : job.kind)
      const { controller } = handle
      const send: Scope<E, R>["send"] = (event) =>
        context.publish({ _tag: "event", event: toTagged(event) }, () => controller.signal.aborted)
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
              scope: requestScope(options.deps, controller),
              send,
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
                    send(handle.identity.event)
                },
              }),
            )
          }
        }
      } catch (error) {
        if (job.kind === "after") {
          // Leave only the failed deadline pending. A same-object update
          // reuses this plan without restarting successful siblings.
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
    detachAll(release)
  }

  return { plan, start, stop }
}

const alarms = <S extends Tagged, E extends Tagged, R>(
  state: S,
  describe: (state: S, work: Work<E, R>) => void,
): ReadonlyMap<WorkKey, Alarm<E>> => {
  const timers = new Map<WorkKey, Alarm<E>>()
  for (const [key, job] of collect(state, describe)) {
    if (job.kind === "after") timers.set(key, job.alarm)
  }
  return timers
}

/** Enable keyed jobs and alarms derived from a snapshot. */
export const work: { bind: typeof bind; alarms: typeof alarms } = { bind, alarms }
