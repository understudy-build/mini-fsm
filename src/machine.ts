import type { DistinctEvents, Inferred, Returns } from "./inference.ts"
import {
  compiledSymbol,
  ignoredStep,
  inFrom,
  toTagged,
  type Change,
  type CompiledNode,
  type LooseHandler,
  type LooseNode,
  type LooseScoped,
  type LooseScopedEffect,
  type LooseStateResult,
} from "./internal.ts"
import type { Bind } from "./lifetime.ts"
import type { Tagged } from "./match.ts"
import {
  IllegalTransition,
  type Work,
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
  type ScopedEffectMap,
  type ScopedMap,
  type SpecDeps,
  type SpecOutput,
  type Step,
} from "./types.ts"

const ignore = () => ignoredStep

const normalizeTo = (to: string | ReadonlyArray<string> | undefined): ReadonlyArray<string> => {
  if (to === undefined) return []
  return typeof to === "string" ? [to] : to
}

const normalizeHandler = <S extends Tagged, E extends Tagged, O extends Tagged>(
  handler: LooseHandler<S, E, O>,
): ((state: S, event: E, emit: Emit<O>) => LooseStateResult<S>) =>
  typeof handler === "string" ? () => handler : handler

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
 * `machine<{ state: S; event: E; output?: O; deps?: R }>()({ ... })`.
 */
export type Builder<Spec extends MachineSpec, Features = unknown> = <
  const H,
  const Shared,
  const Overrides,
  const G extends GraphInput<Spec["state"]>,
  const F extends ScopedMap<Spec["state"], SpecEvents<Spec>> = EmptyRecord,
  const Inv extends { readonly [K in Spec["state"]["_tag"]]?: unknown } = EmptyRecord,
  const A extends ScopedEffectMap<Spec["state"]> = EmptyRecord,
>(
  definition: Features &
    DistinctEvents<Spec> &
    Returns<Spec["state"], SpecEvents<Spec>, H, Shared, Overrides> &
    Definition<Spec["state"], SpecEvents<Spec>, SpecOutput<Spec>, SpecDeps<Spec>, G, F, Inv, A>,
) => Inferred<
  Spec["state"],
  SpecEvents<Spec>,
  SpecOutput<Spec>,
  NormalizeGraph<Spec["state"], G>,
  H,
  Shared,
  Overrides
> &
  Machine<
    Spec["state"],
    SpecEvents<Spec>,
    SpecOutput<Spec>,
    SpecDeps<Spec>,
    NormalizeGraph<Spec["state"], G>,
    ExtractInvokes<Spec["state"], Inv>,
    Spec["event"]
  >

type EventsOnly<S extends Tagged> = {
  readonly work?: never
  readonly effect?: never
  readonly states: {
    readonly [K in S["_tag"]]: {
      readonly invoke?: never
      readonly effect?: never
      readonly after?: never
      readonly detached?: never
    }
  }
}

export type Compilation<S extends Tagged, E extends Tagged, O extends Tagged, R> = {
  states: Readonly<Record<string, CompiledNode<S, E, O, R>>>
  rawScopedEffects: Readonly<Record<string, LooseScopedEffect<S, E, R> | undefined>> | undefined
  requireState: (tag: string, context: string) => void
  describe: ((state: S, work: Work<E, R>) => void) | undefined
}

export type Activities<S extends Tagged, E extends Tagged, O extends Tagged, R> = Pick<
  Machine<S, E, O, R>,
  "effect" | "alarms"
> & {
  done: (state: S, result: unknown) => Step<S, O>
  fail: (state: S, error: unknown) => Step<S, O>
  after: (state: S) => Step<S, O>
  node: (
    raw: LooseNode<S, E, O, R>,
    state: { tag: string } & Pick<CompiledNode<S, E, O, R>, "on" | "to">,
  ) => CompiledNode<S, E, O, R>
  bind: Bind<S, E, O, R> | null
  restart: (node: CompiledNode<S, E, O, R>, change: Change<S>) => boolean
}

/** Define an event-driven machine. Import machine from /work for activities and timers. */
export const machine = <Spec extends MachineSpec>(): Builder<Spec, EventsOnly<Spec["state"]>> =>
  build<Spec>(({ rawScopedEffects, describe }) => ({
    node: (node, { to, on }) => {
      if (
        describe ||
        rawScopedEffects ||
        node.invoke ||
        node.effect ||
        node.after ||
        node.detached !== undefined
      ) {
        throw new TypeError("Import machine from @understudy-build/mini-fsm/work to start work")
      }
      return { to, on }
    },
    bind: null,
    restart: () => false,
    done: ignore,
    fail: ignore,
    after: ignore,
    alarms: () => new Map(),
    effect: () => Promise.resolve(),
  }))

type Compile = <S extends Tagged, E extends Tagged, O extends Tagged, R>(
  input: Compilation<S, E, O, R>,
) => Activities<S, E, O, R>

export const build =
  <Spec extends MachineSpec>(compile: Compile): Builder<Spec> =>
  (definition) => {
    type S = Spec["state"]
    type E = SpecEvents<Spec>
    type O = SpecOutput<Spec>
    type R = SpecDeps<Spec>

    // Lookup by `_tag` guarantees each handler only sees the variants it was typed for.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const rawStates = definition.states as unknown as Readonly<
      Record<string, LooseNode<S, E, O, R>>
    >
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const scopedOn = definition.on as unknown as
      | Readonly<Record<string, LooseScoped<S, E, O> | undefined>>
      | undefined
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const rawScopedEffects = definition.effect as unknown as
      | Readonly<Record<string, LooseScopedEffect<S, E, R> | undefined>>
      | undefined

    const initial = toTagged(definition.initial)
    const requireState = (tag: string, context: string) => {
      if (!Object.hasOwn(rawStates, tag)) {
        throw new Error(`Unknown state "${tag}" in ${context}`)
      }
    }
    requireState(initial._tag, "initial")
    for (const [event, entry] of Object.entries(scopedOn ?? {})) {
      if (entry && entry.from !== "*") {
        for (const tag of entry.from) requireState(tag, `on.${event}.from`)
      }
    }

    const states: Record<string, CompiledNode<S, E, O, R>> = Object.create(null)
    const work = compile({ states, rawScopedEffects, requireState, describe: definition.work })
    for (const [tag, node] of Object.entries(rawStates)) {
      const to = Object.freeze([...normalizeTo(node.to)])
      for (const target of to) requireState(target, `states.${tag}.to`)
      const mergedOn: Record<
        string,
        ((state: S, event: E, emit: Emit<O>) => LooseStateResult<S>) | undefined
      > = Object.create(null)
      if (scopedOn) {
        for (const [eventTag, scoped] of Object.entries(scopedOn)) {
          if (scoped && inFrom(scoped.from, tag)) {
            mergedOn[eventTag] = normalizeHandler(scoped.handle)
          }
        }
      }
      if (node.on) {
        for (const [eventTag, handler] of Object.entries(node.on)) {
          if (handler !== undefined) mergedOn[eventTag] = normalizeHandler(handler)
        }
      }
      states[tag] = work.node(node, { tag, to, on: mergedOn })
    }

    const graph = Object.freeze(
      Object.fromEntries(Object.entries(states).map(([tag, node]) => [tag, node.to])),
    )

    const transition = (state: S, input: EventInput<E>): Step<S, O> => {
      const node = states[state._tag]
      if (!node) return ignoredStep
      const event = toTagged<E>(input)
      const handler = node.on[event._tag]
      if (!handler) return ignoredStep
      return runCollected(node, {
        prev: state,
        trigger: event._tag,
        compute: (emit) => handler(state, event, emit),
        restart: (next) => work.restart(node, { prev: state, next, event: event._tag }),
      })
    }

    return {
      initial,
      alarms: work.alarms,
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
      done: work.done as never,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      fail: work.fail as never,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      after: work.after as never,
      effect: work.effect,
      [compiledSymbol]: work.bind,
    }
  }
