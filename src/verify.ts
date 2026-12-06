import type { Machine, Tagged } from "./index.ts"

export type Trace<S extends Tagged, E extends Tagged> = ReadonlyArray<{
  readonly event: E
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

// Sorted keys, so `{ _tag, n }` and `{ n, _tag }` are one state.
const json = (state: unknown) =>
  JSON.stringify(state, (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  )

/**
 * Sends every sample event in every state the machine can reach from `from` (`machine.initial` by
 * default), breadth first, so a broken invariant comes with its shortest trace. `events` may be a
 * static list or a function of the current state. States are compared by `key`, JSON with sorted
 * keys by default, so keep them plain data.
 */
export const verify = <S extends Tagged, E extends Tagged, O = never>(
  fsm: Machine<S, E, O>,
  {
    events,
    invariants = {},
    from = fsm.initial,
    depth = 12,
    maxStates = 10_000,
    key = json,
  }: {
    // Infer `S` and `E` from the machine alone, so inline events keep their literal tags.
    readonly events: NoInfer<ReadonlyArray<E> | ((state: S) => ReadonlyArray<E>)>
    readonly invariants?: Readonly<Record<string, (state: NoInfer<S>) => boolean>>
    readonly from?: NoInfer<S>
    readonly depth?: number
    readonly maxStates?: number
    readonly key?: (state: NoInfer<S>) => string
  },
): Report<S, E> => {
  const broken = (state: S) => Object.keys(invariants).find((name) => !invariants[name]!(state))
  const eventsFor = typeof events === "function" ? events : () => events
  const initial = from
  const first = broken(initial)
  if (first !== undefined) return { _tag: "broken", invariant: first, initial, trace: [] }

  const seen = new Map([[key(initial), initial]])
  const next = (state: S) =>
    eventsFor(state).flatMap((event) => {
      const step = fsm.transition(state, event)
      return !("state" in step) || seen.has(key(step.state)) ? [] : [{ event, state: step.state }]
    })

  let frontier: Array<{ readonly state: S; readonly trace: Trace<S, E> }> = [
    { state: initial, trace: [] },
  ]
  for (let level = 0; level < depth && frontier.length > 0; level++) {
    const found: typeof frontier = []
    for (const { state, trace } of frontier) {
      for (const move of next(state)) {
        const moveKey = key(move.state)
        // Two events can lead to the same new state.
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
  // A state that may move on but that no sample event changes, such as `loading` with no `resolve`.
  // A new object with the same content changes nothing either.
  const stuck = [...seen.values()].filter(
    (state) =>
      fsm.graph[state._tag as S["_tag"]].length > 0 &&
      eventsFor(state).every((event) => {
        const step = fsm.transition(state, event)
        return !("state" in step) || key(step.state) === key(state)
      }),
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
