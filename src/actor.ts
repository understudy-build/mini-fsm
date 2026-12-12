import {
  abortAllReverse,
  combineErrors,
  compiledSymbol,
  defaultClock,
  dispatchOutput,
  ignoredStep,
  inFrom,
  isEnabled,
  keyChanged,
  resolveDeps,
  resolveSchedule,
  runActivity,
  scheduleChanged,
  scheduleDelayMs,
  toEvent,
  toItemKey,
  type CompiledMachine,
  type CompiledNode,
  type LooseScopedAfter,
  type LooseScopedInvoke,
  type LooseScopedRun,
  type ResolvedSchedule,
} from "./internal.ts"
import type { Tagged } from "./match.ts"
import {
  ActorStopped,
  StepLimitExceeded,
  type Actor,
  type ActorArgs,
  type EventInput,
  type Machine,
  type Scope,
  type SendResult,
  type Step,
  type StepRecord,
  type Trigger,
} from "./types.ts"

const MAX_TIMEOUT = 2_147_483_647
const MAX_SYNC_STEPS = 1_000
const STATE_BUCKET = ""
const SINGLE_KEY: unique symbol = Symbol("single")

type SlotKey = string | number | typeof SINGLE_KEY
type BucketMap<V> = Map<string, Map<SlotKey, V>>
type BucketRef = readonly [string, SlotKey]

type InvokeSlot =
  | { readonly kind: "running"; readonly controller: AbortController }
  | { readonly kind: "settled" }

type RunSlot = { readonly controller: AbortController }

type ArmedTimer = {
  readonly kind: "armed"
  id: unknown
  readonly token: { cancelled: boolean }
  readonly schedule: ResolvedSchedule
}

type FiredTimer = {
  readonly kind: "fired"
  readonly schedule: ResolvedSchedule
}

type TimerSlot = ArmedTimer | FiredTimer

type QueueItem<E extends Tagged> = {
  readonly trigger: Trigger<E>
  readonly stale?: () => boolean
  readonly capture?: (step: Step<Tagged, Tagged>) => void
}

type Waiter<S extends Tagged, E extends Tagged, O extends Tagged> = {
  readonly predicate: (record: StepRecord<S, E, O>) => boolean
  readonly resolve: (record: StepRecord<S, E, O>) => void
  readonly reject: (error: unknown) => void
  readonly cleanup: (() => void) | undefined
}

type TeardownPlan = {
  readonly invokes: Array<BucketRef>
  readonly runs: Array<BucketRef>
  readonly timers: Array<BucketRef>
}

const getSlot = <V>(buckets: BucketMap<V>, bucket: string, key: SlotKey): V | undefined =>
  buckets.get(bucket)?.get(key)

const setSlot = <V>(buckets: BucketMap<V>, bucket: string, key: SlotKey, value: V): void => {
  let map = buckets.get(bucket)
  if (!map) {
    map = new Map()
    buckets.set(bucket, map)
  }
  map.set(key, value)
}

const deleteSlot = <V>(buckets: BucketMap<V>, bucket: string, key: SlotKey): V | undefined => {
  const map = buckets.get(bucket)
  if (!map) return undefined
  const value = map.get(key)
  map.delete(key)
  return value
}

/**
 * Activities and timers run while the actor is active (`subscribe()` or `start()`), or while in a
 * `detached: true` state after activation. An actor nobody subscribes to or starts is inert, so
 * React StrictMode and SSR have no side effects.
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
  const onError = options?.onError
  const depsInput = options?.deps
  const clock = options?.clock ?? defaultClock

  let resolvedInitial: S | undefined
  const getInitial = (): S => {
    if (resolvedInitial === undefined) {
      const init = options?.initial
      resolvedInitial = typeof init === "function" ? init() : (init ?? fsm.initial)
    }
    return resolvedInitial
  }

  let state = slot?.load() ?? getInitial()
  let stopped = false
  let startCount = 0
  let hasActivated = false
  let draining = false

  const invokes: BucketMap<InvokeSlot> = new Map()
  const runs: BucketMap<RunSlot> = new Map()
  const timers: BucketMap<TimerSlot> = new Map()

  const listeners = new Set<(state: S) => void>()
  const waiters = new Set<Waiter<S, E, O>>()
  const queue: Array<QueueItem<E>> = []

  const isStopped = () => stopped

  const reportAsyncError = (error: unknown) => {
    if (onError) {
      onError(error)
      return
    }
    queueMicrotask(() => {
      throw error
    })
  }

  const nodeFor = (s: S) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    meta.states[s._tag] as CompiledNode<S, E, O, R> | undefined

  const shouldRunEffects = (s: S) =>
    !stopped &&
    (startCount > 0 || listeners.size > 0 || (hasActivated && Boolean(nodeFor(s)?.detached)))

  const cancelTimerSlot = (t: TimerSlot | undefined) => {
    if (t?.kind === "armed") {
      t.token.cancelled = true
      clock.clearTimeout(t.id)
    }
  }

  const enqueueAsync = (trigger: Trigger<E>, stale?: () => boolean) => {
    if (stopped || stale?.()) return
    queue.push(stale ? { trigger, stale } : { trigger })
    if (draining) return
    try {
      drain()
    } catch (error) {
      reportAsyncError(error)
    }
  }

  const armTimerIn = (
    bucket: string,
    key: SlotKey,
    schedule: ResolvedSchedule,
    triggerFields: {
      readonly name?: string
      readonly key?: string | number
      readonly item?: unknown
    },
  ) => {
    const totalMs = scheduleDelayMs(schedule, clock)
    const token = { cancelled: false }
    const handle: ArmedTimer = { kind: "armed", id: undefined, token, schedule }
    const tick = (remaining: number) => {
      const chunk = remaining > MAX_TIMEOUT ? MAX_TIMEOUT : remaining
      handle.id = clock.setTimeout(() => {
        if (token.cancelled) return
        const left = remaining - chunk
        if (left > 0) {
          tick(left)
          return
        }
        if (getSlot(timers, bucket, key) === handle) {
          setSlot(timers, bucket, key, { kind: "fired", schedule })
        }
        enqueueAsync(
          { _tag: "after", ms: totalMs, ...triggerFields },
          () => stopped || token.cancelled,
        )
      }, chunk)
    }
    setSlot(timers, bucket, key, handle)
    tick(totalMs)
  }

  const makeRunScope = (controller: AbortController, deps: R | undefined): Scope<E, R> => {
    const isAborted = () => stopped || controller.signal.aborted
    const sendFromRun = (input: EventInput<E>) => {
      if (isAborted()) return
      try {
        enqueueAsync({ _tag: "event", event: toEvent(input) }, isAborted)
      } catch (error) {
        reportAsyncError(error)
      }
    }
    // `deps` is present iff `R` is declared on the machine, matching `Scope<E, R>`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (
      deps !== undefined
        ? { deps, send: sendFromRun, signal: controller.signal }
        : { send: sendFromRun, signal: controller.signal }
    ) as Scope<E, R>
  }

  const startInvokeIn = (
    bucket: string,
    key: SlotKey,
    runPromise: (scope: { readonly deps?: R; readonly signal: AbortSignal }) => Promise<unknown>,
    triggerFields: {
      readonly name?: string
      readonly key?: string | number
      readonly item?: unknown
    },
  ) => {
    const deps = resolveDeps(depsInput)
    const controller = new AbortController()
    const handle: InvokeSlot = { kind: "running", controller }
    setSlot(invokes, bucket, key, handle)
    const isAborted = () => stopped || controller.signal.aborted
    const settle = (kind: "done" | "fail", value: unknown) => {
      if (isAborted()) return
      if (getSlot(invokes, bucket, key) === handle) {
        setSlot(invokes, bucket, key, { kind: "settled" })
      }
      const trigger: Trigger<E> =
        kind === "done"
          ? { _tag: "done", result: value, ...triggerFields }
          : { _tag: "fail", error: value, ...triggerFields }
      enqueueAsync(trigger, isAborted)
    }
    const scope =
      deps !== undefined ? { deps, signal: controller.signal } : { signal: controller.signal }
    let promise: Promise<unknown>
    try {
      promise = Promise.resolve(runPromise(scope))
    } catch (error) {
      promise = Promise.reject(error)
    }
    void promise.then(
      (result) => settle("done", result),
      (error: unknown) => settle("fail", error),
    )
  }

  const startRunIn = (
    bucket: string,
    key: SlotKey,
    startFn: (scope: {
      readonly deps?: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    }) => void | Promise<void>,
    catchFn: ((error: unknown) => E) | undefined,
  ) => {
    const deps = resolveDeps(depsInput)
    const controller = new AbortController()
    setSlot(runs, bucket, key, { controller })
    const scope = makeRunScope(controller, deps) as {
      readonly deps?: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    }
    void runActivity(() => startFn(scope), catchFn, scope, reportAsyncError).catch(reportAsyncError)
  }

  const stillOn = (snapshot: S) =>
    shouldRunEffects(state) && state === snapshot && queue.length === 0

  const ensureStarted = () => {
    if (!shouldRunEffects(state) || queue.length > 0) return
    const snapshot = state
    const node = nodeFor(snapshot)

    // Phase 1: pre-validate all pending timer schedules before starting any side-effecting work.
    const pendingTimers: Array<{
      readonly bucket: string
      readonly key: SlotKey
      readonly schedule: ResolvedSchedule
      readonly fields: {
        readonly name?: string
        readonly key?: string | number
        readonly item?: unknown
      }
    }> = []
    if (
      node?.after &&
      !getSlot(timers, STATE_BUCKET, SINGLE_KEY) &&
      isEnabled(node.after.when, snapshot)
    ) {
      const schedule = resolveSchedule(node.after, snapshot)
      if (schedule)
        pendingTimers.push({ bucket: STATE_BUCKET, key: SINGLE_KEY, schedule, fields: {} })
    }
    for (const raw of meta.scopedAfters) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const entry = raw as unknown as LooseScopedAfter<S, O>
      if (!inFrom(entry.from, snapshot._tag) || !isEnabled(entry.when, snapshot)) continue
      if (entry.items) {
        for (const item of entry.items(snapshot)) {
          const itemKey = toItemKey(entry.key!(item, snapshot))
          if (getSlot(timers, entry.name, itemKey)) continue
          const schedule = resolveSchedule(entry, item, snapshot)
          if (schedule) {
            pendingTimers.push({
              bucket: entry.name,
              key: itemKey,
              schedule,
              fields: { name: entry.name, key: itemKey, item },
            })
          }
        }
      } else if (!getSlot(timers, entry.name, SINGLE_KEY)) {
        const schedule = resolveSchedule(entry, snapshot)
        if (schedule) {
          pendingTimers.push({
            bucket: entry.name,
            key: SINGLE_KEY,
            schedule,
            fields: { name: entry.name },
          })
        }
      }
    }

    // Phase 2: start pending per-state and scoped invokes, runs, and timers.
    if (
      node?.invoke &&
      !getSlot(invokes, STATE_BUCKET, SINGLE_KEY) &&
      isEnabled(node.invoke.when, snapshot)
    ) {
      startInvokeIn(STATE_BUCKET, SINGLE_KEY, (scope) => node.invoke!.run(snapshot, scope), {})
      if (!stillOn(snapshot)) return
    }
    if (
      node?.run &&
      !getSlot(runs, STATE_BUCKET, SINGLE_KEY) &&
      isEnabled(node.run.when, snapshot)
    ) {
      startRunIn(
        STATE_BUCKET,
        SINGLE_KEY,
        (scope) => node.run!.start(snapshot, scope),
        node.run.catch,
      )
      if (!stillOn(snapshot)) return
    }
    for (const raw of meta.scopedInvokes) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const entry = raw as unknown as LooseScopedInvoke<S, O, R>
      if (!inFrom(entry.from, snapshot._tag) || !isEnabled(entry.when, snapshot)) continue
      if (entry.items) {
        for (const item of entry.items(snapshot)) {
          if (!stillOn(snapshot)) return
          const itemKey = toItemKey(entry.key!(item, snapshot))
          if (getSlot(invokes, entry.name, itemKey)) continue
          startInvokeIn(entry.name, itemKey, (scope) => entry.run(item, snapshot, scope), {
            name: entry.name,
            key: itemKey,
            item,
          })
        }
      } else if (!getSlot(invokes, entry.name, SINGLE_KEY)) {
        if (!stillOn(snapshot)) return
        startInvokeIn(entry.name, SINGLE_KEY, (scope) => entry.run(snapshot, scope), {
          name: entry.name,
        })
      }
    }
    for (const raw of meta.scopedRuns) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const entry = raw as unknown as LooseScopedRun<S, E, R>
      if (!inFrom(entry.from, snapshot._tag) || !isEnabled(entry.when, snapshot)) continue
      if (entry.items) {
        for (const item of entry.items(snapshot)) {
          if (!stillOn(snapshot)) return
          const itemKey = toItemKey(entry.key!(item, snapshot))
          if (getSlot(runs, entry.name, itemKey)) continue
          const catchFn = entry.catch
          startRunIn(
            entry.name,
            itemKey,
            (scope) => entry.start(item, snapshot, scope),
            catchFn ? (error) => catchFn(error, item) : undefined,
          )
        }
      } else if (!getSlot(runs, entry.name, SINGLE_KEY)) {
        if (!stillOn(snapshot)) return
        const catchFn = entry.catch
        startRunIn(
          entry.name,
          SINGLE_KEY,
          (scope) => entry.start(snapshot, scope),
          catchFn ? (error) => catchFn(error) : undefined,
        )
      }
    }
    if (!stillOn(snapshot)) return
    for (const pending of pendingTimers) {
      if (!stillOn(snapshot)) return
      if (!getSlot(timers, pending.bucket, pending.key)) {
        armTimerIn(pending.bucket, pending.key, pending.schedule, pending.fields)
      }
    }
  }

  /**
   * Pure pre-computation of every handle that must stop or reset for `prev -> next`.
   * Evaluates all user predicates (`when`, `key`, `items`, `ms`/`at`) BEFORE any abort or commit,
   * so a throwing predicate leaves the actor cleanly on `prev` with nothing torn down.
   */
  const planTeardown = (prev: S, next: S, trigger: Trigger<E>, leftTag: boolean): TeardownPlan => {
    const sameTag = !leftTag && next._tag === prev._tag
    const prevNode = nodeFor(prev)
    const nextNode = nodeFor(next)
    const eventTag = trigger._tag === "event" ? trigger.event._tag : undefined
    const stateRestarted = Boolean(eventTag && prevNode?.restart?.includes(eventTag))

    const clearInvokes: Array<BucketRef> = []
    const clearRuns: Array<BucketRef> = []
    const clearTimers: Array<BucketRef> = []

    // Pre-validate active `after` schedules on `next` when effects will run so invalid delays fail
    // atomically before teardown, commit, or `waitFor` notifications.
    if (shouldRunEffects(next)) {
      if (nextNode?.after && isEnabled(nextNode.after.when, next)) {
        resolveSchedule(nextNode.after, next)
      }
      for (const raw of meta.scopedAfters) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const entry = raw as unknown as LooseScopedAfter<S, O>
        if (!inFrom(entry.from, next._tag) || !isEnabled(entry.when, next)) continue
        if (entry.items) {
          for (const item of entry.items(next)) resolveSchedule(entry, item, next)
        } else {
          resolveSchedule(entry, next)
        }
      }
    }

    // Per-state channels:
    if (!sameTag) {
      if (getSlot(invokes, STATE_BUCKET, SINGLE_KEY)) clearInvokes.push([STATE_BUCKET, SINGLE_KEY])
      if (getSlot(runs, STATE_BUCKET, SINGLE_KEY)) clearRuns.push([STATE_BUCKET, SINGLE_KEY])
      if (getSlot(timers, STATE_BUCKET, SINGLE_KEY)) clearTimers.push([STATE_BUCKET, SINGLE_KEY])
    } else if (prevNode) {
      if (getSlot(invokes, STATE_BUCKET, SINGLE_KEY)) {
        const inv = prevNode.invoke
        const settledSelf =
          (trigger._tag === "done" || trigger._tag === "fail") && trigger.name === undefined
        if (
          !inv ||
          settledSelf ||
          stateRestarted ||
          Boolean(eventTag && inv.restart?.includes(eventTag)) ||
          !isEnabled(inv.when, next) ||
          keyChanged(inv.key, prev, next)
        ) {
          clearInvokes.push([STATE_BUCKET, SINGLE_KEY])
        }
      }
      if (getSlot(runs, STATE_BUCKET, SINGLE_KEY)) {
        const run = prevNode.run
        if (
          !run ||
          stateRestarted ||
          Boolean(eventTag && run.restart?.includes(eventTag)) ||
          !isEnabled(run.when, next) ||
          keyChanged(run.key, prev, next)
        ) {
          clearRuns.push([STATE_BUCKET, SINGLE_KEY])
        }
      }
      const curTimer = getSlot(timers, STATE_BUCKET, SINGLE_KEY)
      if (curTimer) {
        const aft = prevNode.after
        const firedSelf = trigger._tag === "after" && trigger.name === undefined
        if (
          !aft ||
          firedSelf ||
          stateRestarted ||
          Boolean(eventTag && aft.restart?.includes(eventTag)) ||
          !isEnabled(aft.when, next) ||
          keyChanged(aft.key, prev, next) ||
          scheduleChanged(curTimer.schedule, resolveSchedule(aft, next))
        ) {
          clearTimers.push([STATE_BUCKET, SINGLE_KEY])
        }
      }
    }

    // Scoped & `items` invokes:
    for (const raw of meta.scopedInvokes) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const entry = raw as unknown as LooseScopedInvoke<S, O, R>
      const map = invokes.get(entry.name)
      if (!map || map.size === 0) continue
      const activeInNext = inFrom(entry.from, next._tag) && isEnabled(entry.when, next)
      const restarted = Boolean(eventTag && entry.restart?.includes(eventTag))
      const settledSelf =
        (trigger._tag === "done" || trigger._tag === "fail") && trigger.name === entry.name
      if (entry.items) {
        if (!activeInNext || restarted) {
          for (const k of map.keys()) clearInvokes.push([entry.name, k])
          continue
        }
        const nextKeys = new Set<SlotKey>()
        for (const item of entry.items(next)) nextKeys.add(toItemKey(entry.key!(item, next)))
        for (const k of map.keys()) {
          if (!nextKeys.has(k) || (settledSelf && k === trigger.key)) {
            clearInvokes.push([entry.name, k])
          }
        }
      } else if (
        !activeInNext ||
        settledSelf ||
        restarted ||
        keyChanged(entry.key as ((s: S) => unknown) | undefined, prev, next)
      ) {
        clearInvokes.push([entry.name, SINGLE_KEY])
      }
    }

    // Scoped & `items` runs:
    for (const raw of meta.scopedRuns) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const entry = raw as unknown as LooseScopedRun<S, E, R>
      const map = runs.get(entry.name)
      if (!map || map.size === 0) continue
      const activeInNext = inFrom(entry.from, next._tag) && isEnabled(entry.when, next)
      const restarted = Boolean(eventTag && entry.restart?.includes(eventTag))
      if (entry.items) {
        if (!activeInNext || restarted) {
          for (const k of map.keys()) clearRuns.push([entry.name, k])
          continue
        }
        const nextKeys = new Set<SlotKey>()
        for (const item of entry.items(next)) nextKeys.add(toItemKey(entry.key!(item, next)))
        for (const k of map.keys()) {
          if (!nextKeys.has(k)) clearRuns.push([entry.name, k])
        }
      } else if (
        !activeInNext ||
        restarted ||
        keyChanged(entry.key as ((s: S) => unknown) | undefined, prev, next)
      ) {
        clearRuns.push([entry.name, SINGLE_KEY])
      }
    }

    // Scoped & `items` timers:
    for (const raw of meta.scopedAfters) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const entry = raw as unknown as LooseScopedAfter<S, O>
      const map = timers.get(entry.name)
      if (!map || map.size === 0) continue
      const activeInNext = inFrom(entry.from, next._tag) && isEnabled(entry.when, next)
      const restarted = Boolean(eventTag && entry.restart?.includes(eventTag))
      const firedSelf = trigger._tag === "after" && trigger.name === entry.name
      if (entry.items) {
        if (!activeInNext || restarted) {
          for (const k of map.keys()) clearTimers.push([entry.name, k])
          continue
        }
        const nextSchedules = new Map<SlotKey, ResolvedSchedule | undefined>()
        for (const item of entry.items(next)) {
          nextSchedules.set(toItemKey(entry.key!(item, next)), resolveSchedule(entry, item, next))
        }
        for (const [k, existing] of map) {
          if (
            !nextSchedules.has(k) ||
            (firedSelf && k === trigger.key) ||
            scheduleChanged(existing.schedule, nextSchedules.get(k))
          ) {
            clearTimers.push([entry.name, k])
          }
        }
      } else {
        const existing = map.get(SINGLE_KEY)
        if (
          existing &&
          (!activeInNext ||
            firedSelf ||
            restarted ||
            keyChanged(entry.key as ((s: S) => unknown) | undefined, prev, next) ||
            scheduleChanged(existing.schedule, resolveSchedule(entry, next)))
        ) {
          clearTimers.push([entry.name, SINGLE_KEY])
        }
      }
    }

    return { invokes: clearInvokes, runs: clearRuns, timers: clearTimers }
  }

  const applyTeardown = (plan: TeardownPlan, errors: Array<unknown>) => {
    const controllers: Array<AbortController> = []
    for (const [bucket, key] of plan.timers) cancelTimerSlot(deleteSlot(timers, bucket, key))
    for (const [bucket, key] of plan.invokes) {
      const h = deleteSlot(invokes, bucket, key)
      if (h?.kind === "running") controllers.push(h.controller)
    }
    for (const [bucket, key] of plan.runs) {
      const h = deleteSlot(runs, bucket, key)
      if (h) controllers.push(h.controller)
    }
    abortAllReverse(controllers, errors)
  }

  const teardownAll = (force: boolean, errors: Array<unknown>) => {
    const controllers: Array<AbortController> = []
    for (const map of timers.values()) {
      for (const [k, t] of map) {
        if (t.kind === "armed") {
          cancelTimerSlot(t)
          map.delete(k)
        } else if (force) {
          map.delete(k)
        }
      }
    }
    for (const map of invokes.values()) {
      for (const [k, h] of map) {
        if (h.kind === "running") {
          controllers.push(h.controller)
          map.delete(k)
        } else if (force) {
          map.delete(k)
        }
      }
    }
    for (const map of runs.values()) {
      for (const [k, h] of map) {
        controllers.push(h.controller)
        map.delete(k)
      }
    }
    abortAllReverse(controllers, errors)
  }

  const cleanupIdle = () => {
    if (shouldRunEffects(state)) return
    const errors: Array<unknown> = []
    teardownAll(false, errors)
    if (errors.length > 0) throw combineErrors(errors)
  }

  const notifyWaiters = (pending: ReadonlyArray<Waiter<S, E, O>>, record: StepRecord<S, E, O>) => {
    for (const waiter of pending) {
      if (stopped || !waiters.has(waiter)) continue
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

  const emitOutputs = (outputs: ReadonlyArray<O>, errors: Array<unknown>) => {
    if (!onOutput) return
    for (const output of outputs) {
      if (stopped) return
      try {
        dispatchOutput(onOutput, output, { subscribed: listeners.size > 0 })
      } catch (error) {
        errors.push(error)
      }
    }
  }

  const runStep = (trigger: Trigger<E>): Step<S, O> => {
    if (stopped) return ignoredStep
    const pendingWaiters = [...waiters]
    const prev = state
    // Pure transition + `always` resolution: throws cleanly before any state or effect changes.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const metaStep = meta.stepWithMeta(prev, trigger) as unknown as {
      readonly step: Step<S, O>
      readonly leftTag: boolean
    }
    const result = metaStep.step
    const record: StepRecord<S, E, O> = { prev, trigger, step: result }

    if (result._tag === "ignored" || result._tag === "refused") {
      const errors: Array<unknown> = []
      try {
        onStep?.(record)
      } catch (error) {
        errors.push(error)
      }
      if (result._tag === "refused") emitOutputs(result.outputs, errors)
      notifyWaiters(pendingWaiters, record)
      if (errors.length > 0) throw combineErrors(errors)
      return result
    }

    const next = result.state
    const plan = planTeardown(prev, next, trigger, metaStep.leftTag)
    const errors: Array<unknown> = []

    applyTeardown(plan, errors)

    state = next
    if (slot) {
      try {
        slot.save(state)
      } catch (error) {
        errors.push(error)
      }
    }
    if (!stopped && onStep) {
      try {
        onStep(record)
      } catch (error) {
        errors.push(error)
      }
    }
    const listenerSnapshot = [...listeners]
    for (const listener of listenerSnapshot) {
      if (stopped) break
      if (!listeners.has(listener)) continue
      try {
        listener(state)
      } catch (error) {
        errors.push(error)
      }
    }
    if (!stopped) emitOutputs(result.outputs, errors)
    if (!stopped) notifyWaiters(pendingWaiters, record)

    if (errors.length > 0) throw combineErrors(errors)
    return result
  }

  const drain = () => {
    draining = true
    const drainErrors: Array<unknown> = []
    let steps = 0
    try {
      while (!isStopped()) {
        while (!isStopped() && queue.length > 0) {
          const current = queue.shift()!
          if (current.stale?.()) continue
          steps += 1
          if (steps > MAX_SYNC_STEPS) {
            throw new StepLimitExceeded(MAX_SYNC_STEPS, "drain")
          }
          try {
            const step = runStep(current.trigger)
            current.capture?.(step)
          } catch (error) {
            drainErrors.push(error)
          }
        }
        if (isStopped()) break
        try {
          if (shouldRunEffects(state)) ensureStarted()
          else cleanupIdle()
        } catch (error) {
          drainErrors.push(error)
        }
        if (queue.length === 0) break
      }
    } finally {
      queue.length = 0
      draining = false
    }
    if (drainErrors.length > 0) throw combineErrors(drainErrors)
  }

  const send = (input: EventInput<E>): SendResult<S, O> => {
    if (stopped) return ignoredStep
    const trigger: Trigger<E> = { _tag: "event", event: toEvent(input) }
    if (draining) {
      queue.push({ trigger })
      return { _tag: "queued" }
    }
    let captured: Step<S, O> = ignoredStep
    queue.push({
      trigger,
      capture: (step) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        captured = step as Step<S, O>
      },
    })
    drain()
    return captured
  }

  const start = (): (() => void) => {
    if (stopped) return () => {}
    let released = false
    startCount += 1
    hasActivated = true
    if (!draining) {
      try {
        drain()
      } catch (error) {
        startCount = Math.max(0, startCount - 1)
        cleanupIdle()
        throw error
      }
    }
    return () => {
      if (released) return
      released = true
      startCount = Math.max(0, startCount - 1)
      cleanupIdle()
    }
  }

  const subscribe = (listener: (state: S) => void) => {
    if (stopped) {
      listener(state)
      return () => {}
    }
    const entry = (next: S) => listener(next)
    listeners.add(entry)
    hasActivated = true
    try {
      entry(state)
    } catch (error) {
      listeners.delete(entry)
      cleanupIdle()
      throw error
    }
    if (!stopped && listeners.has(entry) && !draining) {
      try {
        drain()
      } catch (error) {
        listeners.delete(entry)
        cleanupIdle()
        throw error
      }
    }
    return () => {
      if (!listeners.delete(entry)) return
      cleanupIdle()
    }
  }

  const waitFor = ((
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
  }) as Actor<S, E, O>["waitFor"]

  let removeAbortListener: (() => void) | undefined

  const stop = () => {
    if (stopped) return
    stopped = true
    removeAbortListener?.()
    removeAbortListener = undefined
    listeners.clear()
    startCount = 0
    queue.length = 0

    const errors: Array<unknown> = []
    const pendingWaiters = [...waiters]
    waiters.clear()

    teardownAll(true, errors)

    for (const waiter of pendingWaiters) {
      waiter.cleanup?.()
      waiter.reject(new ActorStopped())
    }
    if (errors.length > 0) throw combineErrors(errors)
  }

  const actorSignal = options?.signal
  if (actorSignal) {
    if (actorSignal.aborted) {
      stopped = true
    } else {
      const onAbort = () => stop()
      actorSignal.addEventListener("abort", onAbort, { once: true })
      removeAbortListener = () => actorSignal.removeEventListener("abort", onAbort)
    }
  }
  if (options?.start && !stopped) {
    start()
  }

  return {
    get initial() {
      return getInitial()
    },
    get stopped() {
      return stopped
    },
    get: () => state,
    send,
    can: (event, at) => fsm.can(at ?? state, event),
    start,
    subscribe,
    waitFor,
    stop,
  }
}
