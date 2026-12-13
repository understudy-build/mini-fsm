import type { EventInput, Graph, Machine, StateInput, Step, Tagged } from "./index.ts"
import { toTagged } from "./internal.ts"
import type { EmptyRecord } from "./types.ts"

export type VerifyTrigger<E extends Tagged, Result = unknown> =
  | { readonly _tag: "event"; readonly event: E }
  | { readonly _tag: "done"; readonly result: Result }
  | { readonly _tag: "fail"; readonly error: unknown }
  | { readonly _tag: "after" }

export type VerifyRecord<S extends Tagged, E extends Tagged, O extends Tagged = Tagged> = {
  readonly prev: S
  readonly trigger: VerifyTrigger<E>
  readonly step: Step<S, O>
}

type Edge<S extends Tagged, E extends Tagged, O extends Tagged> = {
  readonly trigger: VerifyTrigger<E>
  readonly state: S
  readonly step: Step<S, O>
}

export type Trace<S extends Tagged, E extends Tagged, O extends Tagged = Tagged> = ReadonlyArray<
  Edge<S, E, O>
>

export type StrandedState<S extends Tagged, E extends Tagged> = {
  readonly state: S
  readonly trace: ReadonlyArray<{ readonly trigger: VerifyTrigger<E>; readonly state: S }>
}

/**
 * `stranded` lists states with no path to the supplied `goal` after coverage checks.
 * `verified`: the search finished, every state tag was reached, no non-final state was stuck,
 * and every invariant held. `incomplete`: every invariant held and the search finished, but some
 * tags were `unreached` or `stuck`. `partial`: no invariant broke, but `depth` or `maxStates` cut
 * the search off with states left to explore. `broken`: the shortest trace that breaks `invariant`.
 */
export type Report<S extends Tagged, E extends Tagged, O extends Tagged = Tagged> =
  | {
      readonly _tag: "verified"
      readonly states: number
    }
  | {
      readonly _tag: "stranded"
      readonly states: number
      readonly initial: S
      readonly stranded: ReadonlyArray<StrandedState<S, E>>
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
      readonly trace: Trace<S, E, O>
      /** Present when a `transitions` predicate failed (distinguishes `refused`/`ignored` from `stayed`). */
      readonly step?: Step<S, O>
      /** Exploration errors preserve the completed trace and the input that threw, if any. */
      readonly error?: unknown
      readonly trigger?: VerifyTrigger<E>
    }

export type InvokeSample<A> = (0 extends 1 & A
  ? { readonly done: ReadonlyArray<A> }
  : [A] extends [void]
    ? { readonly done?: ReadonlyArray<A> }
    : { readonly done: ReadonlyArray<A> }) & {
  readonly fail?: ReadonlyArray<unknown>
}

export type InvokeSamples<Inv extends Record<string, unknown>> = {
  readonly [K in keyof Inv]: InvokeSample<Inv[K]>
}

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
  readonly invariants?: Readonly<Record<string, (state: NoInfer<S>) => boolean>>
  /** From every reachable state, at least one path must reach a matching state (AG EF). */
  readonly eventually?: Readonly<Record<string, (state: NoInfer<S>) => boolean>>
  readonly transitions?: Readonly<
    Record<string, (record: VerifyRecord<NoInfer<S>, NoInfer<E>, NoInfer<O>>) => boolean>
  >
  /** List all reachable states with no path to this goal. */
  readonly goal?: (state: NoInfer<S>) => boolean
  readonly from?: NoInfer<StateInput<S>>
  readonly depth?: number
  readonly maxStates?: number
  /** Group equivalent values of one tag. Only the first value per key is expanded. */
  readonly key?: (state: NoInfer<S>) => string
} & ([keyof Inv] extends [never]
  ? { readonly invokes?: never }
  : {
      /** Sample `done` results (and optional `fail` errors) for each state that declares `invoke`. */
      readonly invokes: NoInfer<InvokeSamples<Inv>>
    })

const lex = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const unsupported = (kind: string): never => {
  throw new TypeError(
    `Cannot compare ${kind} structurally. Use data values or pass a custom \`key\` to \`verify\`.`,
  )
}

const encodeObject = (value: object, ancestors: Set<object>): string => {
  if (Object.getOwnPropertySymbols(value).length > 0) unsupported("symbol properties")
  const entries: Array<string> = []
  for (const [k, v] of Object.entries(value).toSorted(([a], [b]) => lex(a, b))) {
    if (k === "toJSON" && typeof v === "function") continue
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
    return Object.is(value, -0) ? "-0" : String(value)
  }
  if (value === undefined) return "$undefined"
  if (typeof value === "bigint") return `$bigint:${value.toString()}`
  if (typeof value !== "object") return unsupported(typeof value)

  if (ancestors.has(value)) {
    throw new TypeError("State contains a circular reference; pass a custom `key` to `verify`")
  }
  ancestors.add(value)
  try {
    if (value instanceof Date) {
      return `$date:${Number.isNaN(value.getTime()) ? "invalid" : value.toISOString()}`
    }
    if (value instanceof RegExp) {
      return `$regexp:[${JSON.stringify(value.toString())},${encode(value.lastIndex, ancestors)}]`
    }
    if (value instanceof Error) {
      const cause = Object.hasOwn(value, "cause")
        ? `["cause",${encode(value.cause, ancestors)}]`
        : "[]"
      const errors = value instanceof AggregateError ? encode(value.errors, ancestors) : "$none"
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
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      return `$view:${Object.prototype.toString.call(value)}:[${bytes.join(",")}]`
    }
    if (value instanceof ArrayBuffer) return `$buffer:[${new Uint8Array(value).join(",")}]`
    const maybeToJson = (value as { readonly toJSON?: unknown }).toJSON
    if (typeof maybeToJson === "function") {
      const projected: unknown = maybeToJson.call(value)
      // The serialized projection can deliberately hide fields used by guards.
      const json = projected === value ? "$self" : encode(projected, ancestors)
      return `$json:[${json},${encodeObject(value, ancestors)}]`
    }
    const proto: unknown = Object.getPrototypeOf(value)
    if (proto === null) return `$dict:${encodeObject(value, ancestors)}`
    if (proto !== Object.prototype) return unsupported(Object.prototype.toString.call(value))
    return encodeObject(value, ancestors)
  } finally {
    ancestors.delete(value)
  }
}

// Structural data, ignoring property and Set/Map insertion order. Use a custom key for identity.
const canonicalKey = (state: unknown): string => encode(state, new Set())

const defaultFail: ReadonlyArray<unknown> = [new Error("fail")]

const evaluate =
  <S extends Tagged, E extends Tagged, O extends Tagged, R>(machine: Machine<S, E, O, R>) =>
  (state: S, trigger: VerifyTrigger<E>): Step<S, O> => {
    switch (trigger._tag) {
      case "event":
        return machine.transition(state, trigger.event)
      case "done":
        return machine.done(state, trigger.result)
      case "fail":
        return machine.fail(state, trigger.error)
      case "after":
        return machine.after(state)
      default:
        throw new TypeError("Unknown replay trigger")
    }
  }

type ReplayRow<S extends Tagged, E extends Tagged, O extends Tagged, Result = unknown> = {
  readonly trigger: VerifyTrigger<E, Result>
  readonly prev?: S | undefined
  readonly state?: S | undefined
  readonly step?: Step<S, O> | undefined
}

/** An event, an explicit timer or invocation outcome, or a record to check against. */
export type ReplayInput<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = Tagged,
  Result = unknown,
> =
  | EventInput<E>
  // Recorded settlements carry unknown results. Handwritten ones must match an invocation.
  | VerifyRecord<S, E, O>
  | Edge<S, E, O>
  | ReplayRow<S, E, O, Result>

export type Replay<S extends Tagged, E extends Tagged, O extends Tagged = Tagged> =
  | {
      readonly _tag: "replayed"
      readonly state: S
      readonly records: ReadonlyArray<VerifyRecord<S, E, O>>
      readonly outputs: ReadonlyArray<O>
    }
  | ({
      readonly _tag: "diverged"
      /** Zero-based index of the first disagreement. */
      readonly index: number
      readonly trigger: VerifyTrigger<E>
    } & (
      | { readonly reason: "prev" | "state"; readonly expected: S; readonly actual: S }
      | { readonly reason: "step"; readonly expected: Step<S, O>; readonly actual: Step<S, O> }
    ))

const same = (left: unknown, right: unknown) =>
  Object.is(left, right) || canonicalKey(left) === canonicalKey(right)

/**
 * Apply events, recorded actor steps or a broken verification report in order. Never starts
 * work, schedules timers or dispatches outputs. A log starts at its first `prev`, other arrays
 * at `machine.initial`. Pass `{ initial, trace }` to check a log against a specific checkpoint.
 */
export const replay = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  G extends Graph<S> = Graph<S>,
  Inv extends Record<string, unknown> = EmptyRecord,
>(
  fsm: Machine<S, E, O, R, G, Inv>,
  source: NoInfer<
    | ReadonlyArray<ReplayInput<S, E, O, Inv[keyof Inv]>>
    | { readonly initial: S; readonly trace: ReadonlyArray<ReplayInput<S, E, O, Inv[keyof Inv]>> }
  >,
): Replay<S, E, O> => {
  const apply = evaluate(fsm)
  const inputs = "trace" in source ? source.trace : source
  const first = inputs[0]
  const start =
    first && typeof first !== "string" && !("_tag" in first) && "prev" in first
      ? first.prev
      : undefined
  let state = "trace" in source ? source.initial : (start ?? fsm.initial)
  const records: Array<VerifyRecord<S, E, O>> = []
  const outputs: Array<O> = []
  for (const [index, input] of inputs.entries()) {
    // Domain events can have fields named trigger, prev, state or step.
    const row: ReplayRow<S, E, O> =
      typeof input === "string" || "_tag" in input
        ? { trigger: { _tag: "event" as const, event: toTagged(input) } }
        : input
    const { trigger } = row
    if (row.prev !== undefined && !same(row.prev, state)) {
      return { _tag: "diverged", index, trigger, reason: "prev", expected: row.prev, actual: state }
    }
    const step = apply(state, trigger)
    records.push({ prev: state, trigger, step })
    if ("state" in step) state = step.state
    if (row.state !== undefined && !same(row.state, state)) {
      return {
        _tag: "diverged",
        index,
        trigger,
        reason: "state",
        expected: row.state,
        actual: state,
      }
    }
    if (row.step !== undefined && !same(row.step, step)) {
      return { _tag: "diverged", index, trigger, reason: "step", expected: row.step, actual: step }
    }
    if ("outputs" in step) for (const output of step.outputs) outputs.push(output)
  }
  return { _tag: "replayed", state, records, outputs }
}

// Keep one incoming edge per discovered state. Copying paths on every move is quadratic
// for a long sequence such as a persistent job with thousands of attempts.
type Path<S extends Tagged, E extends Tagged, O extends Tagged> = {
  readonly edge: Edge<S, E, O>
  readonly parent: Path<S, E, O> | undefined
}

const trace = <S extends Tagged, E extends Tagged, O extends Tagged>(
  path: Path<S, E, O> | undefined,
  last?: Edge<S, E, O>,
): Trace<S, E, O> => {
  const edges = last ? [last] : []
  for (let cursor = path; cursor; cursor = cursor.parent) edges.push(cursor.edge)
  return edges.toReversed()
}

/**
 * Explores every reachable state breadth first from `from` (`machine.initial` by default), firing
 * sample `events`, sample `invokes` settlements, and `after` timers, and returns the shortest
 * counterexample for safety and reachability properties over the sampled graph.
 */
export const verify = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  G extends Graph<S> = Graph<S>,
  Inv extends Record<string, unknown> = EmptyRecord,
>(
  fsm: Machine<S, E, O, R, G, Inv>,
  options: VerifyOptions<S, E, Inv, NoInfer<O>>,
): Report<S, E, O> => {
  const apply = evaluate(fsm)
  const {
    events,
    invariants = {},
    transitions = {},
    eventually = {},
    goal,
    from,
    depth = 12,
    maxStates = 10_000,
    key: group,
  } = options
  const initial = from === undefined ? fsm.initial : toTagged<S>(from)
  if (depth !== Infinity && (!Number.isSafeInteger(depth) || depth < 0)) {
    throw new RangeError("depth must be a non-negative integer or Infinity")
  }
  if (maxStates !== Infinity && (!Number.isSafeInteger(maxStates) || maxStates < 1)) {
    throw new RangeError("maxStates must be a positive integer or Infinity")
  }
  const key = group ? (state: S) => JSON.stringify([state._tag, group(state)]) : canonicalKey
  const invokes = ("invokes" in options ? options.invokes : undefined) as
    | Readonly<
        Record<
          string,
          { readonly done?: ReadonlyArray<unknown>; readonly fail?: ReadonlyArray<unknown> }
        >
      >
    | undefined

  const invariantNames = Object.keys(invariants)
  const transitionNames = Object.keys(transitions)
  const broken = (state: S) => invariantNames.find((name) => !invariants[name]!(state))
  const eventsFor = typeof events === "function" ? events : () => events

  function* triggers(state: S): Generator<VerifyTrigger<E>> {
    for (const input of eventsFor(state)) yield { _tag: "event", event: toTagged(input) }
    const sample = invokes && Object.hasOwn(invokes, state._tag) ? invokes[state._tag] : undefined
    if (sample) {
      for (const result of sample.done ?? [undefined]) yield { _tag: "done", result }
      for (const error of sample.fail ?? defaultFail) yield { _tag: "fail", error }
    }
    yield { _tag: "after" }
    for (const alarm of fsm.alarms(state).values()) {
      yield { _tag: "event", event: toTagged(alarm.event) }
    }
  }

  // The path remembers the first incoming edge for a shortest witness. Reverse
  // edges also include rediscoveries, since a cycle can lead back to a known exit.
  type Visit = { state: S; path: Path<S, E, O> | undefined; parents: Visit[] }
  const seen = new Map<string, Visit>()
  const exits = new Set<Visit>()
  const reached = new Set<S["_tag"]>()
  const root: Visit = { state: initial, path: undefined, parents: [] }
  const failure = (
    error: unknown,
    { path, trigger }: { path: Visit["path"]; trigger?: VerifyTrigger<E> },
  ): Report<S, E, O> => ({
    _tag: "broken",
    invariant:
      (error instanceof Error
        ? error.message || error.name
        : typeof error === "string"
          ? error
          : "") || "Exploration failed",
    initial,
    trace: trace(path),
    error,
    ...(trigger && { trigger }),
  })
  try {
    const first = broken(initial)
    if (first !== undefined) return { _tag: "broken", invariant: first, initial, trace: [] }
    seen.set(key(initial), root)
  } catch (error) {
    return failure(error, root)
  }

  let cut = false
  let frontier = [root]
  for (let level = 0; frontier.length; level++) {
    const next: Visit[] = []
    for (const visit of frontier) {
      const { state: prev, path } = visit
      reached.add(prev._tag)
      try {
        for (const trigger of triggers(prev)) {
          try {
            const step = apply(prev, trigger)
            if (trigger._tag === "after" && step._tag === "ignored") continue
            const state = "state" in step ? step.state : prev
            const edge = { trigger, step, state }
            const violation = transitionNames.find(
              (name) => !transitions[name]!({ prev, trigger, step }),
            )
            if (violation !== undefined)
              return {
                _tag: "broken",
                invariant: violation,
                initial,
                trace: trace(path, edge),
                step,
              }
            if (!("state" in step)) continue
            const id = key(state)
            let target = seen.get(id)
            if (level === depth && !target) {
              cut = true
              continue
            }
            // Check every concrete result even if the group already has a representative.
            const invariant = broken(state)
            if (invariant !== undefined)
              return {
                _tag: "broken",
                invariant,
                initial,
                trace: trace(path, edge),
              }
            if (!target) {
              if (seen.size >= maxStates)
                return { _tag: "partial", states: seen.size, reason: "maxStates", limit: maxStates }
              target = { state, path: { parent: path, edge }, parents: [] }
              seen.set(id, target)
              next.push(target)
            }
            if (target !== visit) target.parents.push(visit)
            if (prev._tag !== state._tag) exits.add(visit)
          } catch (error) {
            return failure(error, { path, trigger })
          }
        }
      } catch (error) {
        return failure(error, visit)
      }
    }
    frontier = next
  }
  if (cut) return { _tag: "partial", states: seen.size, reason: "depth", limit: depth }

  // Set iteration visits newly appended parents once, giving a multi-source BFS.
  const backwards = (seeds: Set<Visit>) => {
    for (const visit of seeds) for (const parent of visit.parents) seeds.add(parent)
  }
  const reach = (predicate: (state: S) => boolean) => {
    const reachable = new Set<Visit>()
    for (const visit of seen.values()) {
      try {
        if (predicate(visit.state)) reachable.add(visit)
      } catch (error) {
        return failure(error, visit)
      }
    }
    backwards(reachable)
    return reachable
  }
  const failures = new Map<Visit, string>()
  for (const [name, predicate] of Object.entries(eventually)) {
    const reachable = reach(predicate)
    if (!(reachable instanceof Set)) return reachable
    for (const visit of seen.values()) {
      if (reachable.has(visit)) continue
      if (!failures.has(visit)) failures.set(visit, name)
      break
    }
  }

  // Discovery order gives the shortest witness across all failed goals.
  if (failures.size > 0) {
    for (const visit of seen.values()) {
      const invariant = failures.get(visit)
      if (invariant !== undefined)
        return { _tag: "broken", invariant, initial, trace: trace(visit.path) }
    }
  }

  // Any parent with an edge across tags already belongs to exits, so walking
  // all incoming edges is equivalent to following same-tag predecessors only.
  backwards(exits)
  const stuck = new Set<S["_tag"]>()
  for (const visit of seen.values()) {
    const tag = visit.state._tag as S["_tag"]
    if (!exits.has(visit) && fsm.graph[tag].length) stuck.add(tag)
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const tags = Object.keys(fsm.graph) as Array<S["_tag"]>
  const unreached = tags.filter((tag) => !reached.has(tag))
  if (goal && !stuck.size && (from !== undefined || !unreached.length)) {
    const reachable = reach(goal)
    if (!(reachable instanceof Set)) return reachable
    const stranded: Array<StrandedState<S, E>> = []
    for (const visit of seen.values()) {
      if (!reachable.has(visit)) {
        const path = trace(visit.path).map(({ trigger, state }) => ({ trigger, state }))
        stranded.push({ state: visit.state, trace: path })
      }
    }
    if (stranded.length) return { _tag: "stranded", states: seen.size, initial, stranded }
  }
  if (unreached.length || stuck.size) {
    return { _tag: "incomplete", states: seen.size, unreached, stuck: [...stuck] }
  }
  return { _tag: "verified", states: seen.size }
}

export { manualClock, type ManualClock } from "./clock.ts"
