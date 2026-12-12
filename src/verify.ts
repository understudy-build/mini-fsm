import type { EventInput, Graph, InvokeMeta, Machine, Step, Tagged } from "./index.ts"
import {
  compiledSymbol,
  inFrom,
  isEnabled,
  resolveSchedule,
  toItemKey,
  type CompiledMachine,
  type LooseScopedAfter,
  type LooseScopedInvoke,
} from "./internal.ts"

export type VerifyTrigger<E extends Tagged> =
  | { readonly _tag: "event"; readonly event: E }
  | {
      readonly _tag: "done"
      readonly result: unknown
      readonly name?: string
      readonly key?: string | number
    }
  | {
      readonly _tag: "fail"
      readonly error: unknown
      readonly name?: string
      readonly key?: string | number
    }
  | {
      readonly _tag: "after"
      readonly name?: string
      readonly key?: string | number
    }

export type VerifyRecord<S extends Tagged, E extends Tagged, O extends Tagged = Tagged> = {
  readonly prev: S
  readonly trigger: VerifyTrigger<E>
  readonly step: Step<S, O>
}

export type Trace<S extends Tagged, E extends Tagged> = ReadonlyArray<{
  readonly trigger: VerifyTrigger<E>
  readonly state: S
}>

/**
 * `verified`: the search finished, every state tag was reached, no non-final state was trapped
 * in its own tag, and every safety (`invariants`, `transitions`) and liveness (`eventually`)
 * property held.
 * `incomplete`: properties held and the search finished, but some tags were `unreached` or `stuck`.
 * `partial`: nothing broke, but `depth` or `maxStates` cut the search off with states left to explore.
 * `broken`: the shortest trace that breaks `invariant` (or throws a runtime transition error).
 */
export type Report<S extends Tagged, E extends Tagged, O extends Tagged = Tagged> =
  | {
      readonly _tag: "verified"
      readonly states: number
    }
  | {
      readonly _tag: "incomplete"
      readonly states: number
      readonly unreached: ReadonlyArray<S["_tag"]>
      readonly stuck: ReadonlyArray<S["_tag"]>
    }
  | {
      readonly _tag: "partial"
      readonly states: number
      readonly reason: "depth" | "maxStates"
      readonly limit: number
    }
  | {
      readonly _tag: "broken"
      readonly invariant: string
      readonly initial: S
      readonly trace: Trace<S, E>
      /** Present when a `transitions` predicate failed (distinguishes `refused`/`ignored` from `stayed`). */
      readonly step?: Step<S, O>
      /** Present when a handler threw (e.g. `IllegalTransition`, `StepLimitExceeded`, `RangeError`). */
      readonly error?: unknown
    }

export type InvokeSampleObject<A> = (0 extends 1 & A
  ? { readonly done: ReadonlyArray<A> }
  : [A] extends [void]
    ? { readonly done?: ReadonlyArray<A> }
    : { readonly done: ReadonlyArray<A> }) & {
  readonly fail?: ReadonlyArray<unknown>
}

export type InvokeSample<A, S = Tagged, Item = never> =
  | InvokeSampleObject<A>
  | ([Item] extends [never]
      ? (state: S) => InvokeSampleObject<A>
      : (state: S, item: Item) => InvokeSampleObject<A>)

type SampleFor<V> = 0 extends 1 & V
  ? InvokeSample<V>
  : [V] extends [InvokeMeta<infer A, infer St, infer Item>]
    ? InvokeSample<A, St, Item>
    : InvokeSample<V>

export type InvokeSamples<Inv extends Record<string, unknown>> = {
  readonly [K in keyof Inv]: SampleFor<Inv[K]>
}

// oxlint-disable-next-line typescript/no-generated-empty-object-type
type EmptyRecord = Record<never, never>

export type VerifyOptions<
  S extends Tagged,
  E extends Tagged,
  Inv extends Record<string, unknown> = EmptyRecord,
  O extends Tagged = Tagged,
> = {
  // Infer `S` and `E` from the machine alone, so inline events keep their literal tags.
  readonly events: NoInfer<
    ReadonlyArray<EventInput<E>> | ((state: S) => ReadonlyArray<EventInput<E>>)
  >
  /** Safety predicates that must hold in every reachable state (`AG P`). */
  readonly invariants?: Readonly<Record<string, (state: NoInfer<S>) => boolean>>
  /** Step predicates checked on every attempted transition, including `ignored`, `refused`, and back-edges. */
  readonly transitions?: Readonly<
    Record<string, (record: VerifyRecord<NoInfer<S>, NoInfer<E>, NoInfer<O>>) => boolean>
  >
  /**
   * Liveness / reachability predicates (`AG EF P`): from every reachable state, there must exist a
   * path to some state satisfying the predicate. Catches deadlocks, livelocks, and oscillations.
   */
  readonly eventually?: Readonly<Record<string, (state: NoInfer<S>) => boolean>>
  readonly from?: NoInfer<S>
  readonly depth?: number
  readonly maxStates?: number
  readonly key?: (state: NoInfer<S>) => string
} & ([keyof Inv] extends [never]
  ? { readonly invokes?: never }
  : {
      /**
       * Sample `done` results (and optional `fail` errors) for each state-level or scoped `invoke`.
       * Accepts a static object or a function `(state, item?) => { done, fail? }`.
       */
      readonly invokes: NoInfer<InvokeSamples<Inv>>
    })

const lex = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const encodeObject = (value: object, ancestors: Set<object>): string => {
  const entries: Array<string> = []
  for (const [k, v] of Object.entries(value).toSorted(([a], [b]) => lex(a, b))) {
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue
    entries.push(`${JSON.stringify(k)}:${encode(v, ancestors)}`)
  }
  return `{${entries.join(",")}}`
}

const encode = (value: unknown, ancestors: Set<object>): string => {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value)
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "$nan"
    if (value === Infinity) return "$inf"
    if (value === -Infinity) return "$-inf"
    return Object.is(value, -0) ? "0" : String(value)
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return "$undefined"
  }
  if (typeof value === "bigint") return `$bigint:${value.toString()}`
  if (typeof value !== "object") return "$undefined"

  if (ancestors.has(value)) {
    throw new TypeError("State contains a circular reference; pass a custom `key` to `verify`")
  }
  ancestors.add(value)
  try {
    if (value instanceof Date) {
      return `$date:${Number.isNaN(value.getTime()) ? "invalid" : value.toISOString()}`
    }
    if (value instanceof RegExp) {
      return `$regexp:${value.toString()}`
    }
    if (value instanceof Error) {
      const cause = Object.hasOwn(value, "cause")
        ? `["cause",${encode(value.cause, ancestors)}]`
        : "[]"
      const errors = value instanceof AggregateError ? encode(value.errors, ancestors) : "[]"
      return `$error:[${JSON.stringify(value.name)},${JSON.stringify(value.message)},${cause},${errors},${encodeObject(value, ancestors)}]`
    }
    if (value instanceof Set) {
      const items = [...value].map((item) => encode(item, ancestors)).toSorted(lex)
      return `$set:[${items.join(",")}]`
    }
    if (value instanceof Map) {
      const entries = [...value]
        .map(([k, v]) => `[${encode(k, ancestors)},${encode(v, ancestors)}]`)
        .toSorted(lex)
      return `$map:[${entries.join(",")}]`
    }
    if (Array.isArray(value)) {
      const items: Array<string> = []
      for (let i = 0; i < value.length; i++) {
        items.push(i in value ? encode(value[i], ancestors) : "$hole")
      }
      return `[${items.join(",")}]`
    }
    const maybeToJson = (value as { readonly toJSON?: unknown }).toJSON
    if (typeof maybeToJson === "function") {
      const projected: unknown = maybeToJson.call(value)
      if (projected !== value) return `$json:${encode(projected, ancestors)}`
    }
    return encodeObject(value, ancestors)
  } finally {
    ancestors.delete(value)
  }
}

// Canonical structural key: sorted plain-object keys plus lossless encoding for Set, Map, Error,
// Date, RegExp, bigint, non-finite numbers, sparse arrays, and `toJSON()` objects.
const canonicalKey = (state: unknown): string => encode(state, new Set())

const defaultFail: ReadonlyArray<unknown> = [new Error("fail")]

type RawSample =
  | { readonly done?: ReadonlyArray<unknown>; readonly fail?: ReadonlyArray<unknown> }
  | ((
      state: unknown,
      item?: unknown,
    ) => { readonly done?: ReadonlyArray<unknown>; readonly fail?: ReadonlyArray<unknown> })

const resolveSample = (raw: RawSample, state: unknown, item?: unknown) =>
  typeof raw === "function" ? raw(state, item) : raw

type StepOutcome<S extends Tagged, E extends Tagged, O extends Tagged> =
  | { readonly _tag: "ok"; readonly trigger: VerifyTrigger<E>; readonly step: Step<S, O> }
  | { readonly _tag: "error"; readonly trigger: VerifyTrigger<E>; readonly error: unknown }

/**
 * Explores every reachable state breadth first from `from` (`machine.initial` by default), firing
 * sample `events`, per-state/scoped/keyed `invokes` settlements, and `after` timers (`ms` & `at`),
 * checking safety (`invariants`, `transitions`), liveness (`eventually`), reachability, and stuck states.
 */
export const verify = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  G extends Graph<S> = Graph<S>,
  Inv extends Record<string, unknown> = EmptyRecord,
  Meta extends Record<string, InvokeMeta> = EmptyRecord,
  Alw extends S["_tag"] = S["_tag"],
>(
  fsm: Machine<S, E, O, R, G, Inv, Meta, Alw>,
  options: VerifyOptions<S, E, [keyof Meta] extends [never] ? Inv : Meta, NoInfer<O>>,
): Report<S, E, O> => {
  // Erase `Inv` locally so `pure.step` / `pure.done` accept dynamic sample values from `invokes`.
  const pure: Machine<S, E, O, R> = fsm
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const compiled = (fsm as unknown as { readonly [compiledSymbol]?: CompiledMachine })[
    compiledSymbol
  ]
  const {
    events,
    invariants = {},
    transitions = {},
    eventually = {},
    from = fsm.initial,
    depth = 12,
    maxStates = 10_000,
    key = canonicalKey,
  } = options
  // Erase `InvokeSamples` generic map to runtime lookup indexed by state tag or invoke name.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const invokes = ("invokes" in options ? options.invokes : undefined) as unknown as
    | Readonly<Record<string, RawSample | undefined>>
    | undefined

  const invariantNames = Object.keys(invariants)
  const transitionNames = Object.keys(transitions)
  const eventuallyNames = Object.keys(eventually)
  const broken = (state: S) => invariantNames.find((name) => !invariants[name]!(state))
  const brokenTransition = (prev: S, trigger: VerifyTrigger<E>, step: Step<S, O>) =>
    transitionNames.find((name) => !transitions[name]!({ prev, trigger, step }))
  const eventsFor = typeof events === "function" ? events : () => events
  const initial = from
  const first = broken(initial)
  if (first !== undefined) return { _tag: "broken", invariant: first, initial, trace: [] }

  const tryStep = (trigger: VerifyTrigger<E>, run: () => Step<S, O>): StepOutcome<S, E, O> => {
    try {
      return { _tag: "ok", trigger, step: run() }
    } catch (error) {
      return { _tag: "error", trigger, error }
    }
  }

  const stepsFrom = (state: S): Array<StepOutcome<S, E, O>> => {
    const outcomes: Array<StepOutcome<S, E, O>> = []
    for (const input of eventsFor(state)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const event = (typeof input === "string" ? { _tag: input } : input) as E
      outcomes.push(tryStep({ _tag: "event", event }, () => pure.transition(state, input)))
    }

    // Per-state `invoke`.
    const node = compiled?.states[state._tag]
    const rawStateSample = invokes?.[state._tag]
    if (rawStateSample && (!node?.invoke || isEnabled(node.invoke.when, state))) {
      const sample = resolveSample(rawStateSample, state)
      for (const result of sample.done ?? [undefined]) {
        outcomes.push(tryStep({ _tag: "done", result }, () => pure.done(state, result)))
      }
      for (const error of sample.fail ?? defaultFail) {
        outcomes.push(tryStep({ _tag: "fail", error }, () => pure.fail(state, error)))
      }
    }

    // Top-level scoped & keyed `invoke`s.
    if (compiled) {
      for (const raw of compiled.scopedInvokes) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const entry = raw as unknown as LooseScopedInvoke<S, O, R>
        if (!inFrom(entry.from, state._tag) || !isEnabled(entry.when, state)) continue
        const rawSample = invokes?.[entry.name]
        if (!rawSample) continue
        if (entry.items) {
          for (const item of entry.items(state)) {
            const itemKey = toItemKey(entry.key!(item, state))
            const sample = resolveSample(rawSample, state, item)
            for (const result of sample.done ?? [undefined]) {
              outcomes.push(
                tryStep({ _tag: "done", result, name: entry.name, key: itemKey }, () =>
                  pure.step(state, { _tag: "done", result, name: entry.name, key: itemKey, item }),
                ),
              )
            }
            for (const error of sample.fail ?? defaultFail) {
              outcomes.push(
                tryStep({ _tag: "fail", error, name: entry.name, key: itemKey }, () =>
                  pure.step(state, { _tag: "fail", error, name: entry.name, key: itemKey, item }),
                ),
              )
            }
          }
        } else {
          const sample = resolveSample(rawSample, state)
          for (const result of sample.done ?? [undefined]) {
            outcomes.push(
              tryStep({ _tag: "done", result, name: entry.name }, () =>
                pure.step(state, { _tag: "done", result, name: entry.name }),
              ),
            )
          }
          for (const error of sample.fail ?? defaultFail) {
            outcomes.push(
              tryStep({ _tag: "fail", error, name: entry.name }, () =>
                pure.step(state, { _tag: "fail", error, name: entry.name }),
              ),
            )
          }
        }
      }
    }

    // Per-state `after`.
    const stateAfterOutcome = tryStep({ _tag: "after" }, () => pure.after(state))
    if (stateAfterOutcome._tag === "error" || stateAfterOutcome.step._tag !== "ignored") {
      outcomes.push(stateAfterOutcome)
    }

    // Top-level scoped & keyed `after`s.
    if (compiled) {
      for (const raw of compiled.scopedAfters) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const entry = raw as unknown as LooseScopedAfter<S, O>
        if (!inFrom(entry.from, state._tag) || !isEnabled(entry.when, state)) continue
        if (entry.items) {
          for (const item of entry.items(state)) {
            const itemKey = toItemKey(entry.key!(item, state))
            const outcome = tryStep({ _tag: "after", name: entry.name, key: itemKey }, () => {
              if (resolveSchedule(entry, item, state) === undefined) return { _tag: "ignored" }
              return pure.step(state, {
                _tag: "after",
                ms: 0,
                name: entry.name,
                key: itemKey,
                item,
              })
            })
            if (outcome._tag === "error" || outcome.step._tag !== "ignored") {
              outcomes.push(outcome)
            }
          }
        } else {
          const outcome = tryStep({ _tag: "after", name: entry.name }, () => {
            if (resolveSchedule(entry, state) === undefined) return { _tag: "ignored" }
            return pure.step(state, { _tag: "after", ms: 0, name: entry.name })
          })
          if (outcome._tag === "error" || outcome.step._tag !== "ignored") {
            outcomes.push(outcome)
          }
        }
      }
    }

    return outcomes
  }

  const initialKey = key(initial)
  const seen = new Map([[initialKey, initial]])
  const traceByKey = new Map<string, Trace<S, E>>([[initialKey, []]])
  const adj = new Map<string, Set<string>>([[initialKey, new Set()]])
  const revAdj = new Map<string, Set<string>>([[initialKey, new Set()]])

  const addEdge = (fromKey: string, toKey: string) => {
    let out = adj.get(fromKey)
    if (!out) {
      out = new Set()
      adj.set(fromKey, out)
    }
    out.add(toKey)
    let incoming = revAdj.get(toKey)
    if (!incoming) {
      incoming = new Set()
      revAdj.set(toKey, incoming)
    }
    incoming.add(fromKey)
  }

  let frontier: Array<{ readonly key: string; readonly state: S; readonly trace: Trace<S, E> }> = [
    { key: initialKey, state: initial, trace: [] },
  ]
  for (let level = 0; level < depth && frontier.length > 0; level++) {
    const found: typeof frontier = []
    for (const { key: stateKey, state, trace } of frontier) {
      for (const outcome of stepsFrom(state)) {
        if (outcome._tag === "error") {
          const msg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
          return {
            _tag: "broken",
            invariant: msg,
            initial,
            trace: [...trace, { trigger: outcome.trigger, state }],
            error: outcome.error,
          }
        }
        const { trigger, step } = outcome
        const failedTransition = brokenTransition(state, trigger, step)
        if (failedTransition !== undefined) {
          return {
            _tag: "broken",
            invariant: failedTransition,
            initial,
            trace: [...trace, { trigger, state: "state" in step ? step.state : state }],
            step,
          }
        }
        if (!("state" in step)) continue
        const moveKey = key(step.state)
        if (seen.has(moveKey)) {
          addEdge(stateKey, moveKey)
          continue
        }
        const path = [...trace, { trigger, state: step.state }]
        const invariant = broken(step.state)
        if (invariant !== undefined) return { _tag: "broken", invariant, initial, trace: path }
        if (seen.size >= maxStates) {
          return { _tag: "partial", states: seen.size, reason: "maxStates", limit: maxStates }
        }
        seen.set(moveKey, step.state)
        traceByKey.set(moveKey, path)
        adj.set(moveKey, new Set())
        revAdj.set(moveKey, new Set())
        addEdge(stateKey, moveKey)
        found.push({ key: moveKey, state: step.state, trace: path })
      }
    }
    frontier = found
  }

  // Check transitions and target invariants out of the final frontier too, and report `partial` if any reach unseen states.
  let hasUnseen = false
  for (const { key: stateKey, state, trace } of frontier) {
    for (const outcome of stepsFrom(state)) {
      if (outcome._tag === "error") {
        const msg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
        return {
          _tag: "broken",
          invariant: msg,
          initial,
          trace: [...trace, { trigger: outcome.trigger, state }],
          error: outcome.error,
        }
      }
      const { trigger, step } = outcome
      const failedTransition = brokenTransition(state, trigger, step)
      if (failedTransition !== undefined) {
        return {
          _tag: "broken",
          invariant: failedTransition,
          initial,
          trace: [...trace, { trigger, state: "state" in step ? step.state : state }],
          step,
        }
      }
      if ("state" in step) {
        const moveKey = key(step.state)
        if (seen.has(moveKey)) {
          addEdge(stateKey, moveKey)
        } else {
          hasUnseen = true
        }
      }
    }
  }
  if (hasUnseen) {
    return { _tag: "partial", states: seen.size, reason: "depth", limit: depth }
  }

  // Check liveness properties (`AG EF P`) via O(V + E) reverse BFS from every P-satisfying state.
  for (const name of eventuallyNames) {
    const pred = eventually[name]!
    const canReach = new Set<string>()
    const work: Array<string> = []
    for (const [k, s] of seen) {
      if (pred(s)) {
        canReach.add(k)
        work.push(k)
      }
    }
    for (let i = 0; i < work.length; i++) {
      const current = work[i]!
      const parents = revAdj.get(current)
      if (!parents) continue
      for (const parent of parents) {
        if (!canReach.has(parent)) {
          canReach.add(parent)
          work.push(parent)
        }
      }
    }
    // `seen` preserves BFS discovery order, so the first unreachable state has the shortest trace.
    for (const k of seen.keys()) {
      if (!canReach.has(k)) {
        return {
          _tag: "broken",
          invariant: name,
          initial,
          trace: traceByKey.get(k)!,
        }
      }
    }
  }

  const reached = new Set([...seen.values()].map((state) => state._tag))
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const tags = Object.keys(fsm.graph) as Array<S["_tag"]>

  // True tag-reachability `stuck` check in O(V + E): a non-final state is stuck if NO path in the
  // explored graph can leave its `_tag` to reach another state tag (catches trapped same-tag loops
  // while avoiding false positives when a custom `key` abstracts a counter).
  const canEscapeTag = new Set<string>()
  const escapeQueue: Array<string> = []
  for (const [fromKey, fromState] of seen) {
    if (fsm.graph[fromState._tag as S["_tag"]].length === 0) {
      canEscapeTag.add(fromKey)
      continue
    }
    const targets = adj.get(fromKey)
    if (!targets) continue
    for (const toKey of targets) {
      const toState = seen.get(toKey)
      if (toState && toState._tag !== fromState._tag) {
        canEscapeTag.add(fromKey)
        escapeQueue.push(fromKey)
        break
      }
    }
  }
  for (let i = 0; i < escapeQueue.length; i++) {
    const cur = escapeQueue[i]!
    const curTag = seen.get(cur)!._tag
    const parents = revAdj.get(cur)
    if (!parents) continue
    for (const parent of parents) {
      if (!canEscapeTag.has(parent) && seen.get(parent)!._tag === curTag) {
        canEscapeTag.add(parent)
        escapeQueue.push(parent)
      }
    }
  }

  const stuckSet = new Set<S["_tag"]>()
  for (const [k, s] of seen) {
    if (!canEscapeTag.has(k)) stuckSet.add(s._tag)
  }
  const unreached = tags.filter((tag) => !reached.has(tag))
  const stuckTags = [...stuckSet]
  if (unreached.length > 0 || stuckTags.length > 0) {
    return {
      _tag: "incomplete",
      states: seen.size,
      unreached,
      stuck: stuckTags,
    }
  }
  return {
    _tag: "verified",
    states: seen.size,
  }
}
