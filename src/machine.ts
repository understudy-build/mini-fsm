import type { Activities, Uses } from "./activities.ts"
import type { DistinctEvents, Transition, Returns } from "./inference.ts"
import {
  compiledSymbol,
  ignoredStep,
  inFrom,
  toTagged,
  type CompiledNode,
  type LooseHandler,
  type LooseNode,
  type LooseScoped,
  type LooseStateResult,
} from "./internal.ts"
import type { Tagged } from "./match.ts"
import {
  IllegalTransition,
  type SpecEvents,
  type Definition,
  type Emit,
  type EmptyRecord,
  type EventInput,
  type ExtractInvokes,
  type GraphInput,
  type Machine,
  type MachineSpec,
  type NormalizeGraph,
  type ScopedMap,
  type SpecDeps,
  type SpecOutput,
  type Step,
} from "./types.ts"

const ignore = () => ignoredStep

export const runCollected = <S extends Tagged, O extends Tagged>(
  node: { readonly to: ReadonlyArray<string> },
  {
    prev,
    trigger,
    compute,
    restart,
  }: {
    prev: S
    trigger: string
    compute: (emit: Emit<O>) => LooseStateResult<S>
    restart?: (next: S) => boolean
  },
): Step<S, O> => {
  const outputs: Array<O> = []
  let open = true
  let raw: LooseStateResult<S>
  try {
    raw = compute((output) => {
      if (!open) throw new Error("`emit` was called once its handler returned")
      outputs.push(toTagged(output))
    })
  } finally {
    open = false
  }
  if (raw === undefined) return { _tag: "refused", outputs }
  // Bare string targets normalize to `{ _tag }`, validated against `node.to` below.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const next = (typeof raw === "string" ? { _tag: raw } : raw) as S
  if (next._tag !== prev._tag) {
    if (!node.to.includes(next._tag)) {
      throw new IllegalTransition(prev._tag, next._tag, trigger)
    }
    return { _tag: "entered", state: next, outputs }
  }
  return {
    _tag: !restart || restart(next) ? "entered" : "stayed",
    state: next,
    outputs,
  }
}

/**
 * Curried with named type arguments so `state`, `event`, optional `output`, and optional `deps`
 * are explicit while the `graph`, scoped `on` lists, and `invoke` result types are inferred:
 * `f.machine<{ state: S; event: E; output?: O; deps?: R }>()({ ... })`.
 */
type Builder<Spec extends MachineSpec> = <
  const H,
  const Shared,
  const Overrides,
  const G extends GraphInput<Spec["state"]>,
  const Inv extends GraphInput<Spec["state"]>,
  const F extends ScopedMap<Spec["state"], SpecEvents<Spec>> = EmptyRecord,
>(
  definition: DistinctEvents<Spec> &
    Returns<Spec["state"], SpecEvents<Spec>, H, Shared, Overrides> &
    Definition<Spec["state"], SpecEvents<Spec>, SpecOutput<Spec>, SpecDeps<Spec>, G, F, Inv, Spec>,
) => {
  readonly transition: Transition<
    Spec["state"],
    SpecEvents<Spec>,
    SpecOutput<Spec>,
    NormalizeGraph<Spec["state"], G>,
    H,
    Shared,
    Overrides
  >
} & Machine<
  Spec["state"],
  SpecEvents<Spec>,
  SpecOutput<Spec>,
  SpecDeps<Spec>,
  NormalizeGraph<Spec["state"], G>,
  ExtractInvokes<Spec["state"], Inv>,
  Spec["event"]
>

/** Define a machine. Each `use` declaration brings its own runtime. */
export const machine =
  <Spec extends MachineSpec>(): Builder<Spec> =>
  (definition) => {
    type S = Spec["state"]
    type E = SpecEvents<Spec>
    type O = SpecOutput<Spec>
    type R = SpecDeps<Spec>

    // Lookup by `_tag` guarantees each handler only sees the variants it was typed for.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const rawStates = definition.states as unknown as Readonly<Record<string, LooseNode<S, E, O>>>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const scopedOn = definition.on as unknown as
      | Readonly<Record<string, LooseScoped<S, E, O> | undefined>>
      | undefined
    const initial = toTagged(definition.initial)
    const requireState = (tag: string, context: string) => {
      if (!Object.hasOwn(rawStates, tag)) {
        throw new Error(`Unknown state "${tag}" in ${context}`)
      }
    }
    requireState(initial._tag, "initial")
    const shared = Object.entries(scopedOn ?? {})
    for (const [event, entry] of shared) {
      if (entry && entry.from !== "*") {
        for (const tag of entry.from) requireState(tag, `on.${event}.from`)
      }
    }

    const states: Record<string, CompiledNode<S, E, O, R>> = Object.create(null)
    let work: Activities<S, E, O, R> | undefined
    const add = (owner: { readonly use?: unknown }, tag?: string) => {
      // Reject misplaced activity fields in JavaScript before any work can be lost.
      if ("invoke" in owner || "after" in owner || "effect" in owner) {
        throw new TypeError("Declare activities in use")
      }
      // The public declaration hides each activity's implementation and config.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const use = owner.use as Uses<S, E, O, R> | undefined
      if (use === undefined) return
      const items = Array.isArray(use) ? use : [use]
      if (!items.length || items.some((item) => typeof item?.configure !== "function"))
        throw new TypeError("Invalid use")
      for (const item of items) {
        work ??= item.configure({ states, requireState })
        work.add(item, tag)
      }
    }
    add(definition)
    for (const [tag, node] of Object.entries(rawStates)) {
      const to = Object.freeze(typeof node.to === "string" ? [node.to] : [...(node.to ?? [])])
      for (const target of to) requireState(target, `states.${tag}.to`)
      const mergedOn: Record<string, LooseHandler<S, E, O> | undefined> = Object.create(null)
      for (const [eventTag, scoped] of shared) {
        if (scoped && inFrom(scoped.from, tag)) {
          mergedOn[eventTag] = scoped.handle
        }
      }
      if (node.on) {
        for (const [eventTag, handler] of Object.entries(node.on)) {
          if (handler !== undefined) mergedOn[eventTag] = handler
        }
      }
      states[tag] = { to, on: mergedOn, detached: node.detached }
      add(node, tag)
    }

    const graph = Object.freeze(
      Object.fromEntries(Object.entries(states).map(([tag, node]) => [tag, node.to])),
    )

    const transition = (state: S, input: EventInput<E>): Step<S, O> => {
      const node = states[state._tag]
      if (!node) return ignoredStep
      const event = toTagged<E>(input)
      const handler = node.on[event._tag]
      if (handler === undefined) return ignoredStep
      return runCollected(node, {
        prev: state,
        trigger: event._tag,
        compute: (emit) => (typeof handler === "string" ? handler : handler(state, event, emit)),
        restart: (next) => work?.restart(node, { prev: state, next, event: event._tag }) ?? false,
      })
    }

    return {
      initial,
      alarms: work?.alarms ?? (() => new Map()),
      // `fromEntries` drops the keys, which are exactly the tags `G` maps.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      graph: graph as never,
      // Runtime `transition`, `done`, `fail`, and `after` return only `K | G[K][number]`
      // (enforced by types and `IllegalTransition`).
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      transition: transition as never,
      // `stayed` or `entered`.
      can: (state, event) => "state" in transition(state, event),
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      done: (work?.done ?? ignore) as never,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      fail: (work?.fail ?? ignore) as never,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      after: (work?.after ?? ignore) as never,
      effect: work?.effect ?? (() => Promise.resolve()),
      [compiledSymbol]: work?.bind ?? null,
    }
  }
