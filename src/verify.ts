import type { EventInput, Graph, Machine, Step, Tagged } from "./index.ts"

export type VerifyTrigger<E extends Tagged> =
  | { readonly _tag: "event"; readonly event: E }
  | { readonly _tag: "done"; readonly result: unknown }
  | { readonly _tag: "fail"; readonly error: unknown }
  | { readonly _tag: "after" }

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
  readonly invariants?: Readonly<Record<string, (state: NoInfer<S>) => boolean>>
  readonly transitions?: Readonly<
    Record<string, (record: VerifyRecord<NoInfer<S>, NoInfer<E>, NoInfer<O>>) => boolean>
  >
  readonly from?: NoInfer<S>
  readonly depth?: number
  readonly maxStates?: number
  readonly key?: (state: NoInfer<S>) => string
} & ([keyof Inv] extends [never]
  ? { readonly invokes?: never }
  : {
      /** Sample `done` results (and optional `fail` errors) for each state that declares `invoke`. */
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

/**
 * Explores every reachable state breadth first from `from` (`machine.initial` by default), firing
 * sample `events`, sample `invokes` settlements, and `after` timers, and returns the shortest
 * trace that breaks any state `invariant` or `transition` invariant.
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
  // Erase `Inv` locally so `pure.done` accepts untyped sample values from `invokes`.
  const pure: Machine<S, E, O, R> = fsm
  const {
    events,
    invariants = {},
    transitions = {},
    from = fsm.initial,
    depth = 12,
    maxStates = 10_000,
    key = canonicalKey,
  } = options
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
  const brokenTransition = (prev: S, trigger: VerifyTrigger<E>, step: Step<S, O>) =>
    transitionNames.find((name) => !transitions[name]!({ prev, trigger, step }))
  const eventsFor = typeof events === "function" ? events : () => events
  const initial = from
  const first = broken(initial)
  if (first !== undefined) return { _tag: "broken", invariant: first, initial, trace: [] }

  const stepsFrom = (
    state: S,
  ): Array<{ readonly trigger: VerifyTrigger<E>; readonly step: Step<S, O> }> => {
    const steps: Array<{ readonly trigger: VerifyTrigger<E>; readonly step: Step<S, O> }> = []
    for (const input of eventsFor(state)) {
      const step = pure.transition(state, input)
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const event = (typeof input === "string" ? { _tag: input } : input) as E
      steps.push({ trigger: { _tag: "event", event }, step })
    }
    const sample = invokes?.[state._tag]
    if (sample) {
      for (const result of sample.done ?? [undefined]) {
        steps.push({ trigger: { _tag: "done", result }, step: pure.done(state, result) })
      }
      for (const error of sample.fail ?? defaultFail) {
        steps.push({ trigger: { _tag: "fail", error }, step: pure.fail(state, error) })
      }
    }
    const afterStep = pure.after(state)
    if (afterStep._tag !== "ignored") {
      steps.push({ trigger: { _tag: "after" }, step: afterStep })
    }
    return steps
  }

  const seen = new Map([[key(initial), initial]])

  let frontier: Array<{ readonly state: S; readonly trace: Trace<S, E> }> = [
    { state: initial, trace: [] },
  ]
  for (let level = 0; level < depth && frontier.length > 0; level++) {
    const found: typeof frontier = []
    for (const { state, trace } of frontier) {
      for (const { trigger, step } of stepsFrom(state)) {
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
        // Two triggers can lead to the same new state.
        if (seen.has(moveKey)) continue
        if (seen.size >= maxStates) {
          return { _tag: "partial", states: seen.size, reason: "maxStates", limit: maxStates }
        }
        seen.set(moveKey, step.state)
        const path = [...trace, { trigger, state: step.state }]
        const invariant = broken(step.state)
        if (invariant !== undefined) return { _tag: "broken", invariant, initial, trace: path }
        found.push({ state: step.state, trace: path })
      }
    }
    frontier = found
  }

  // Check transitions out of the final frontier too, and report `partial` if any reach unseen states.
  let hasUnseen = false
  for (const { state, trace } of frontier) {
    for (const { trigger, step } of stepsFrom(state)) {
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
      if ("state" in step && !seen.has(key(step.state))) {
        hasUnseen = true
      }
    }
  }
  if (hasUnseen) {
    return { _tag: "partial", states: seen.size, reason: "depth", limit: depth }
  }

  const reached = new Set([...seen.values()].map((state) => state._tag))
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const tags = Object.keys(fsm.graph) as Array<S["_tag"]>
  // A state that may move on but that no sample trigger changes.
  // A new object with the same content changes nothing either.
  const stuck = [...seen.values()].filter(
    (state) =>
      fsm.graph[state._tag as S["_tag"]].length > 0 &&
      stepsFrom(state).every(({ step }) => !("state" in step) || key(step.state) === key(state)),
  )
  const unreached = tags.filter((tag) => !reached.has(tag))
  const stuckTags = [...new Set(stuck.map((state) => state._tag))]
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
