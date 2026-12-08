import {
  compiledSymbol,
  ignoredStep,
  keyChanged,
  resolveDelay,
  toEvent,
  type CompiledMachine,
  type CompiledNode,
  type LooseHandler,
  type LooseNode,
  type LooseScoped,
} from "./internal.ts"
import type { Tagged } from "./match.ts"
import {
  IllegalTransition,
  type Definition,
  type Emit,
  type EmptyRecord,
  type EventInput,
  type ExtractInvokes,
  type Graph,
  type Machine,
  type MachineSpec,
  type Scope,
  type ScopedMap,
  type SpecDeps,
  type SpecOutput,
  type Step,
} from "./types.ts"

const runCollected = <S extends Tagged, O>(
  node: { readonly to: ReadonlyArray<string> },
  prev: S,
  trigger: string,
  compute: (emit: Emit<O>) => S | undefined,
  restartActivity: (next: S) => boolean,
): Step<S, O> => {
  const outputs: Array<O> = []
  let open = true
  let next: S | undefined
  try {
    next = compute((output) => {
      if (!open) throw new Error("`emit` was called once its handler returned")
      outputs.push(output)
    })
  } finally {
    open = false
  }
  if (next === undefined || next === prev) return { _tag: "refused", outputs }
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
    const G extends Graph<Spec["state"]>,
    const F extends ScopedMap<Spec["state"], Spec["event"]> = EmptyRecord,
    const Inv extends { readonly [K in Spec["state"]["_tag"]]?: unknown } = EmptyRecord,
  >(
    definition: Definition<
      Spec["state"],
      Spec["event"],
      SpecOutput<Spec>,
      SpecDeps<Spec>,
      G,
      F,
      Inv
    >,
  ) => Machine<
    Spec["state"],
    Spec["event"],
    SpecOutput<Spec>,
    SpecDeps<Spec>,
    G,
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

    const states: Record<string, CompiledNode<S, E, O, R>> = {}
    for (const [tag, node] of Object.entries(rawStates)) {
      const mergedOn: Record<string, LooseHandler<S, E, O> | undefined> = {}
      if (scopedOn) {
        for (const [eventTag, scoped] of Object.entries(scopedOn)) {
          if (scoped && (scoped.from === "*" || scoped.from.includes(tag))) {
            mergedOn[eventTag] = scoped.handle
          }
        }
      }
      if (node.on) {
        for (const [eventTag, handler] of Object.entries(node.on)) {
          if (handler !== undefined) mergedOn[eventTag] = handler
        }
      }
      if (node.restart) {
        for (const eventTag of node.restart) {
          if (!mergedOn[eventTag]) {
            throw new Error(
              `State "${tag}" lists "${eventTag}" in \`restart\`, but has no handler for it`,
            )
          }
        }
      }
      states[tag] = {
        ...node,
        on: mergedOn,
        invoke: node.invoke ? node.invoke((cfg) => cfg) : undefined,
      }
    }

    const graph = Object.fromEntries(Object.entries(states).map(([tag, node]) => [tag, node.to]))

    const transition = (state: S, input: EventInput<E>): Step<S, O> => {
      const node = states[state._tag]
      if (!node) return ignoredStep
      const event = toEvent(input)
      const handler = node.on[event._tag]
      if (!handler) return ignoredStep
      return runCollected(
        node,
        state,
        event._tag,
        (emit) => handler(state, event, emit),
        (next) =>
          Boolean(node.restart?.includes(event._tag)) ||
          keyChanged(node.invoke?.key, state, next) ||
          keyChanged(node.after?.key, state, next),
      )
    }

    const done = (state: S, result: unknown): Step<S, O> => {
      const node = states[state._tag]
      return node?.invoke
        ? runCollected(
            node,
            state,
            "done",
            (emit) => node.invoke!.done(state, result, emit),
            () => true,
          )
        : ignoredStep
    }

    const fail = (state: S, error: unknown): Step<S, O> => {
      const node = states[state._tag]
      return node?.invoke
        ? runCollected(
            node,
            state,
            "fail",
            (emit) => node.invoke!.fail(state, error, emit),
            () => true,
          )
        : ignoredStep
    }

    const after = (state: S): Step<S, O> => {
      const node = states[state._tag]
      if (!node?.after || resolveDelay(node.after, state) === undefined) return ignoredStep
      return runCollected(
        node,
        state,
        "after",
        (emit) => node.after!.to(state, emit),
        () => true,
      )
    }

    return {
      initial: definition.initial,
      // `fromEntries` drops the keys, which are exactly the tags `G` maps.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      graph: graph as never,
      // Runtime `transition` returns only `K | G[K][number]` (enforced by types and `IllegalTransition`).
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      transition: transition as never,
      // `stayed` or `entered`.
      can: (state: S, event: EventInput<E>) => "state" in transition(state, event),
      done,
      fail,
      after,
      run: (state: S, scope: Scope<E, R>) => {
        const node = states[state._tag]
        if (!node?.run) return Promise.resolve()
        const activity = node.run
        // `new Promise` turns a synchronous throw into a rejection, so both take one path.
        return new Promise<void>((resolve) =>
          resolve(
            activity(
              state,
              scope as {
                readonly deps?: R
                readonly send: (event: EventInput<E>) => void
                readonly signal: AbortSignal
              },
            ),
          ),
        ).catch((error: unknown) => {
          // The state is gone: its late errors are dropped, like its late sends.
          if (scope.signal.aborted) return
          if (!node.catch) throw error
          scope.send(node.catch(error))
        })
      },
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      [compiledSymbol]: { states } as unknown as CompiledMachine,
    }
  }
