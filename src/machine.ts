import {
  compiledSymbol,
  ignoredStep,
  inFrom,
  keyChanged,
  matchesResetOn,
  resolveDelay,
  runActivity,
  toTagged,
  type CompiledMachine,
  type CompiledNode,
  type CompiledScopedEffect,
  type LooseEffect,
  type LooseEffectConfig,
  type LooseHandler,
  type LooseNode,
  type LooseResetOn,
  type LooseScoped,
  type LooseScopedEffect,
  type LooseStateResult,
} from "./internal.ts"
import type { Tagged } from "./match.ts"
import {
  IllegalTransition,
  type Definition,
  type Emit,
  type EmptyRecord,
  type EventInput,
  type ExtractInvokes,
  type GraphInput,
  type Machine,
  type MachineSpec,
  type NormalizeGraph,
  type Scope,
  type ScopedEffectMap,
  type ScopedMap,
  type SpecDeps,
  type SpecOutput,
  type Step,
} from "./types.ts"

const normalizeTo = (to: string | ReadonlyArray<string> | undefined): ReadonlyArray<string> => {
  if (to === undefined) return []
  return typeof to === "string" ? [to] : to
}

const normalizeHandler = <S extends Tagged, E extends Tagged, O extends Tagged>(
  handler: LooseHandler<S, E, O>,
): ((state: S, event: E, emit: Emit<O>) => LooseStateResult<S>) =>
  typeof handler === "string" ? () => handler : handler

const normalizeEffect = <S extends Tagged, E extends Tagged, R>(
  effect: LooseEffect<S, E, R> | undefined,
): LooseEffectConfig<S, E, R> | undefined => {
  if (effect === undefined) return undefined
  return typeof effect === "function" ? { start: effect } : effect
}

const validateResetOn = (
  tag: string,
  field: string,
  resetOn: LooseResetOn | undefined,
  mergedOn: Readonly<Record<string, unknown>>,
) => {
  if (resetOn === undefined || resetOn === "*") return
  const events = typeof resetOn === "string" ? [resetOn] : resetOn
  for (const eventTag of events) {
    if (!mergedOn[eventTag]) {
      throw new Error(
        `State "${tag}" lists "${eventTag}" in \`${field}\`, but has no handler for it`,
      )
    }
  }
}

const runCollected = <S extends Tagged, O extends Tagged>(
  node: { readonly to: ReadonlyArray<string> },
  prev: S,
  trigger: string,
  compute: (emit: Emit<O>) => LooseStateResult<S>,
  restartActivity: (next: S) => boolean,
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
    _tag: restartActivity(next) ? "entered" : "stayed",
    state: next,
    outputs,
  }
}

/**
 * Curried with named type arguments so `state`, `event`, optional `output`, and optional `deps`
 * are explicit while the `graph`, scoped `on` lists, and `invoke` result types are inferred:
 * `machine<{ state: S; event: E; output?: O; deps?: R }>()({ ... })`.
 */
export const machine =
  <Spec extends MachineSpec>(): (<
    const G extends GraphInput<Spec["state"]>,
    const F extends ScopedMap<Spec["state"], Spec["event"]> = EmptyRecord,
    const Inv extends { readonly [K in Spec["state"]["_tag"]]?: unknown } = EmptyRecord,
    const A extends ScopedEffectMap<Spec["state"]> = EmptyRecord,
  >(
    definition: Definition<
      Spec["state"],
      Spec["event"],
      SpecOutput<Spec>,
      SpecDeps<Spec>,
      G,
      F,
      Inv,
      A
    >,
  ) => Machine<
    Spec["state"],
    Spec["event"],
    SpecOutput<Spec>,
    SpecDeps<Spec>,
    NormalizeGraph<Spec["state"], G>,
    ExtractInvokes<Spec["state"], Inv>
  >) =>
  (definition) => {
    type S = Spec["state"]
    type E = Spec["event"]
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

    const scopedEffects: Array<CompiledScopedEffect<S, E, R>> = []
    if (rawScopedEffects) {
      for (const [name, entry] of Object.entries(rawScopedEffects)) {
        if (entry) scopedEffects.push({ ...entry, name })
      }
    }

    const states: Record<string, CompiledNode<S, E, O, R>> = {}
    for (const [tag, node] of Object.entries(rawStates)) {
      const mergedOn: Record<
        string,
        ((state: S, event: E, emit: Emit<O>) => LooseStateResult<S>) | undefined
      > = {}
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
      const invoke = node.invoke ? node.invoke((cfg) => cfg) : undefined
      const effect = normalizeEffect(node.effect)
      validateResetOn(tag, "after.resetOn", node.after?.resetOn, mergedOn)
      validateResetOn(tag, "invoke.resetOn", invoke?.resetOn, mergedOn)
      validateResetOn(tag, "effect.resetOn", effect?.resetOn, mergedOn)
      states[tag] = {
        to: normalizeTo(node.to),
        on: mergedOn,
        invoke,
        after: node.after,
        effect,
      }
    }

    const graph = Object.fromEntries(Object.entries(states).map(([tag, node]) => [tag, node.to]))
    const initial = toTagged(definition.initial)

    const transition = (state: S, input: EventInput<Spec["event"]>): Step<S, O> => {
      const node = states[state._tag]
      if (!node) return ignoredStep
      const event = toTagged(input)
      const handler = node.on[event._tag]
      if (!handler) return ignoredStep
      return runCollected(
        node,
        state,
        event._tag,
        (emit) => handler(state, event, emit),
        (next) =>
          matchesResetOn(node.invoke?.resetOn, event._tag) ||
          keyChanged(node.invoke?.key, state, next) ||
          matchesResetOn(node.effect?.resetOn, event._tag) ||
          keyChanged(node.effect?.key, state, next) ||
          matchesResetOn(node.after?.resetOn, event._tag) ||
          keyChanged(node.after?.key, state, next),
      )
    }

    const done = (state: S, result: unknown): Step<S, O> => {
      const node = states[state._tag]
      if (!node?.invoke) return ignoredStep
      const handler = node.invoke.done
      return runCollected(
        node,
        state,
        "done",
        (emit) => (typeof handler === "string" ? handler : handler(state, result, emit)),
        () => true,
      )
    }

    const fail = (state: S, error: unknown): Step<S, O> => {
      const node = states[state._tag]
      if (!node?.invoke) return ignoredStep
      const handler = node.invoke.fail
      return runCollected(
        node,
        state,
        "fail",
        (emit) => (typeof handler === "string" ? handler : handler(state, error, emit)),
        () => true,
      )
    }

    const after = (state: S): Step<S, O> => {
      const node = states[state._tag]
      if (!node?.after || resolveDelay(node.after, state) === undefined) return ignoredStep
      const handler = node.after.to
      return runCollected(
        node,
        state,
        "after",
        (emit) => (typeof handler === "string" ? handler : handler(state, emit)),
        () => true,
      )
    }

    return {
      initial,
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
      done: done as never,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      fail: fail as never,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      after: after as never,
      effect: (state: S, scope: Scope<E, R>) => {
        const node = states[state._tag]
        if (!node?.effect) return Promise.resolve()
        return runActivity(
          node.effect.start,
          node.effect.catch,
          state,
          scope as {
            readonly deps?: R
            readonly send: (event: EventInput<E>) => void
            readonly signal: AbortSignal
          },
        )
      },
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      [compiledSymbol]: { states, scopedEffects } as unknown as CompiledMachine,
    }
  }
