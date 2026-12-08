import type { EventInput, Graph, Machine, Tagged } from "./index.ts"

export type VerifyTrigger<E extends Tagged> =
  | { readonly _tag: "event"; readonly event: E }
  | { readonly _tag: "done"; readonly result: unknown }
  | { readonly _tag: "fail"; readonly error: unknown }
  | { readonly _tag: "after" }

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
export type Report<S extends Tagged, E extends Tagged> =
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
  Inv extends Record<string, unknown>,
> = {
  // Infer `S` and `E` from the machine alone, so inline events keep their literal tags.
  readonly events: NoInfer<
    ReadonlyArray<EventInput<E>> | ((state: S) => ReadonlyArray<EventInput<E>>)
  >
  readonly invariants?: Readonly<Record<string, (state: NoInfer<S>) => boolean>>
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

// Sorted keys, so `{ _tag, n }` and `{ n, _tag }` are one state.
const json = (state: unknown) =>
  JSON.stringify(state, (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  )

const defaultFail: ReadonlyArray<unknown> = [new Error("fail")]

// oxlint-disable-next-line typescript/no-generated-empty-object-type
type EmptyRecord = Record<never, never>

/**
 * Explores every reachable state breadth first from `from` (`machine.initial` by default), firing
 * sample `events`, sample `invokes` settlements, and `after` timers, and returns the shortest
 * trace that breaks any invariant. States are compared by `key` (sorted-key JSON by default).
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
  options: VerifyOptions<S, E, Inv>,
): Report<S, E> => {
  const {
    events,
    invariants = {},
    from = fsm.initial,
    depth = 12,
    maxStates = 10_000,
    key = json,
  } = options
  const invokes = ("invokes" in options ? options.invokes : undefined) as
    | Readonly<
        Record<
          string,
          { readonly done?: ReadonlyArray<unknown>; readonly fail?: ReadonlyArray<unknown> }
        >
      >
    | undefined

  const broken = (state: S) => Object.keys(invariants).find((name) => !invariants[name]!(state))
  const eventsFor = typeof events === "function" ? events : () => events
  const initial = from
  const first = broken(initial)
  if (first !== undefined) return { _tag: "broken", invariant: first, initial, trace: [] }

  const movesFrom = (
    state: S,
  ): Array<{ readonly trigger: VerifyTrigger<E>; readonly state: S }> => {
    const moves: Array<{ readonly trigger: VerifyTrigger<E>; readonly state: S }> = []
    for (const input of eventsFor(state)) {
      const step = fsm.transition(state, input)
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const event = (typeof input === "string" ? { _tag: input } : input) as E
      if ("state" in step) moves.push({ trigger: { _tag: "event", event }, state: step.state })
    }
    const sample = invokes?.[state._tag]
    if (sample) {
      for (const result of sample.done ?? [undefined]) {
        const step = fsm.done(state, result)
        if ("state" in step) moves.push({ trigger: { _tag: "done", result }, state: step.state })
      }
      for (const error of sample.fail ?? defaultFail) {
        const step = fsm.fail(state, error)
        if ("state" in step) moves.push({ trigger: { _tag: "fail", error }, state: step.state })
      }
    }
    const afterStep = fsm.after(state)
    if ("state" in afterStep) moves.push({ trigger: { _tag: "after" }, state: afterStep.state })
    return moves
  }

  const seen = new Map([[key(initial), initial]])
  const next = (state: S) => movesFrom(state).filter((move) => !seen.has(key(move.state)))

  let frontier: Array<{ readonly state: S; readonly trace: Trace<S, E> }> = [
    { state: initial, trace: [] },
  ]
  for (let level = 0; level < depth && frontier.length > 0; level++) {
    const found: typeof frontier = []
    for (const { state, trace } of frontier) {
      for (const move of next(state)) {
        const moveKey = key(move.state)
        // Two triggers can lead to the same new state.
        if (seen.has(moveKey)) continue
        if (seen.size >= maxStates) {
          return { _tag: "partial", states: seen.size, reason: "maxStates", limit: maxStates }
        }
        seen.set(moveKey, move.state)
        const path = [...trace, move]
        const invariant = broken(move.state)
        if (invariant !== undefined) return { _tag: "broken", invariant, initial, trace: path }
        found.push({ state: move.state, trace: path })
      }
    }
    frontier = found
  }

  // States left at `depth` with nowhere new to go still finish the search.
  if (frontier.some(({ state }) => next(state).length > 0)) {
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
      movesFrom(state).every((move) => key(move.state) === key(state)),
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
