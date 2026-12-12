import {
  compiledSymbol,
  ignoredStep,
  inFrom,
  isEnabled,
  keyChanged,
  resolveSchedule,
  runActivity,
  toEvent,
  toItemKey,
  type CompiledMachine,
  type CompiledNode,
  type LooseHandler,
  type LooseNode,
  type LooseScopedAfter,
  type LooseScopedInvoke,
  type LooseScopedOnEntry,
  type LooseScopedRule,
  type LooseScopedRun,
  type LooseStateRun,
  type StepMetaResult,
} from "./internal.ts"
import type { Tagged } from "./match.ts"
import {
  IllegalTransition,
  StepLimitExceeded,
  type CombinedInvokeMeta,
  type CombinedInvokes,
  type Definition,
  type Emit,
  type EmptyRecord,
  type EventInput,
  type ExtractAlwaysTags,
  type Graph,
  type Machine,
  type MachineSpec,
  type Scope,
  type ScopedAfterMap,
  type ScopedMap,
  type ScopedRunMap,
  type SpecDeps,
  type SpecOutput,
  type Step,
  type Trigger,
} from "./types.ts"

const MAX_ALWAYS_STEPS = 64

const materializeNext = <S extends Tagged>(
  prev: S,
  raw: S | Record<string, unknown> | undefined,
): S | undefined => {
  if (raw === undefined || raw === prev) return undefined
  if (typeof (raw as { readonly _tag?: unknown })._tag !== "string") {
    // Sound `SameTagPatch` return from a scoped handler: merge fields while keeping `prev._tag`.
    return { ...prev, ...raw, _tag: prev._tag }
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return raw as S
}

const ignoredMeta: StepMetaResult<never, never> = { step: ignoredStep, leftTag: false }

const runCollected = <S extends Tagged, E extends Tagged, O, R>(
  states: Readonly<Record<string, CompiledNode<S, E, O, R>>>,
  node: CompiledNode<S, E, O, R>,
  prev: S,
  trigger: string,
  compute: (emit: Emit<O>) => S | Record<string, unknown> | undefined,
  restartActivity: (next: S) => boolean,
): StepMetaResult<S, O> => {
  const outputs: Array<O> = []
  let open = true
  const emit: Emit<O> = (output) => {
    if (!open) throw new Error("`emit` was called once its handler returned")
    outputs.push(output)
  }
  let current: S
  let entered = false
  let leftTag = false
  try {
    const materialized = materializeNext(prev, compute(emit))
    if (materialized === undefined) return { step: { _tag: "refused", outputs }, leftTag: false }
    current = materialized
    if (current._tag !== prev._tag) {
      if (!node.to.includes(current._tag)) {
        throw new IllegalTransition(prev._tag, current._tag, trigger)
      }
      entered = true
      leftTag = true
    } else {
      entered = restartActivity(current)
    }

    // Settle chained `always` transitions atomically inside the pure step.
    let hops = 0
    while (true) {
      const nextNode = states[current._tag]
      if (!nextNode?.always) break
      const autoRaw = nextNode.always(current, emit)
      if (autoRaw === undefined || autoRaw === current) break
      if (autoRaw._tag !== current._tag) {
        if (!nextNode.to.includes(autoRaw._tag)) {
          throw new IllegalTransition(current._tag, autoRaw._tag, "always")
        }
        entered = true
        leftTag = true
      }
      current = autoRaw
      hops += 1
      if (hops >= MAX_ALWAYS_STEPS) {
        throw new StepLimitExceeded(MAX_ALWAYS_STEPS, "always")
      }
    }
  } finally {
    open = false
  }
  return {
    step: {
      _tag: entered ? "entered" : "stayed",
      state: current,
      outputs,
    },
    leftTag,
  }
}

const checkRestartList = (
  tag: string,
  list: ReadonlyArray<string> | undefined,
  mergedOn: Readonly<Record<string, unknown>>,
) => {
  if (!list) return
  for (const eventTag of list) {
    if (!mergedOn[eventTag]) {
      throw new Error(
        `State "${tag}" lists "${eventTag}" in \`restart\`, but has no handler for it`,
      )
    }
  }
}

const normalizeStateRun = <S extends Tagged, E extends Tagged, R>(
  raw: LooseNode<S, E, unknown, R>["run"],
  siblingCatch: ((error: unknown) => E) | undefined,
): LooseStateRun<S, E, R> | undefined => {
  if (!raw) return undefined
  if (typeof raw === "function") {
    return siblingCatch ? { start: raw, catch: siblingCatch } : { start: raw }
  }
  const catchFn = raw.catch ?? siblingCatch
  return catchFn ? { ...raw, catch: catchFn } : raw
}

/**
 * Curried with named type arguments so `state`, `event`, optional `output`, and optional `deps`
 * are explicit while the `graph`, scoped handlers, `always` tags, and `invoke` result types are
 * inferred: `machine<{ state: S; event: E; output?: O; deps?: R }>()({ ... })`.
 */
export const machine =
  <Spec extends MachineSpec>(): (<
    const G extends Graph<Spec["state"]>,
    const F extends ScopedMap<Spec["event"]> = EmptyRecord,
    const Inv extends { readonly [K in Spec["state"]["_tag"]]?: unknown } = EmptyRecord,
    const A extends ScopedRunMap = EmptyRecord,
    const SInv extends Record<string, unknown> = EmptyRecord,
    const SAft extends ScopedAfterMap = EmptyRecord,
    const Alw extends { readonly [K in Spec["state"]["_tag"]]?: unknown } = EmptyRecord,
  >(
    definition: Definition<
      Spec["state"],
      Spec["event"],
      SpecOutput<Spec>,
      SpecDeps<Spec>,
      G,
      F,
      Inv,
      A,
      SInv,
      SAft,
      Alw
    >,
  ) => Machine<
    Spec["state"],
    Spec["event"],
    SpecOutput<Spec>,
    SpecDeps<Spec>,
    G,
    CombinedInvokes<Inv, SInv>,
    CombinedInvokeMeta<Inv, SInv>,
    ExtractAlwaysTags<Spec["state"], Alw>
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
    const scopedOnRaw = definition.on as unknown as
      | Readonly<Record<string, LooseScopedOnEntry<S, E, O> | undefined>>
      | undefined
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const rawScopedInvokes = definition.invoke as unknown as
      | Readonly<
          Record<
            string,
            | ((
                task: (
                  cfg: Omit<LooseScopedInvoke<S, O, R>, "name">,
                ) => Omit<LooseScopedInvoke<S, O, R>, "name">,
              ) => Omit<LooseScopedInvoke<S, O, R>, "name">)
            | undefined
          >
        >
      | undefined
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const rawScopedRuns = definition.run as unknown as
      | Readonly<
          Record<
            string,
            | Omit<LooseScopedRun<S, E, R>, "name">
            | ((
                each: (
                  cfg: Omit<LooseScopedRun<S, E, R>, "name">,
                ) => Omit<LooseScopedRun<S, E, R>, "name">,
              ) => Omit<LooseScopedRun<S, E, R>, "name">)
            | undefined
          >
        >
      | undefined
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const rawScopedAfters = definition.after as unknown as
      | Readonly<
          Record<
            string,
            | Omit<LooseScopedAfter<S, O>, "name">
            | ((
                each: (
                  cfg: Omit<LooseScopedAfter<S, O>, "name">,
                ) => Omit<LooseScopedAfter<S, O>, "name">,
              ) => Omit<LooseScopedAfter<S, O>, "name">)
            | undefined
          >
        >
      | undefined

    // Compile scoped `on` rules (supporting both single `{ from, handle }` and `(rule) => [...]`).
    const scopedRulesByEvent: Record<string, ReadonlyArray<LooseScopedRule<S, E, O>>> = {}
    if (scopedOnRaw) {
      for (const [eventTag, entry] of Object.entries(scopedOnRaw)) {
        if (!entry) continue
        scopedRulesByEvent[eventTag] = typeof entry === "function" ? entry((rule) => rule) : [entry]
      }
    }

    const states: Record<string, CompiledNode<S, E, O, R>> = {}
    for (const [tag, node] of Object.entries(rawStates)) {
      const mergedOn: Record<string, LooseHandler<S, E, O> | undefined> = {}
      for (const [eventTag, rules] of Object.entries(scopedRulesByEvent)) {
        for (const rule of rules) {
          if (inFrom(rule.from, tag)) {
            mergedOn[eventTag] = rule.handle
            break
          }
        }
      }
      if (node.on) {
        for (const [eventTag, handler] of Object.entries(node.on)) {
          if (handler !== undefined) mergedOn[eventTag] = handler
        }
      }
      const invoke = node.invoke ? node.invoke((cfg) => cfg) : undefined
      const run = normalizeStateRun(node.run, node.catch)
      checkRestartList(tag, node.restart, mergedOn)
      checkRestartList(tag, invoke?.restart, mergedOn)
      checkRestartList(tag, run?.restart, mergedOn)
      checkRestartList(tag, node.after?.restart, mergedOn)

      states[tag] = {
        to: node.to,
        detached: Boolean(node.detached),
        on: mergedOn,
        always: node.always,
        restart: node.restart,
        invoke,
        after: node.after,
        run,
      }
    }

    const scopedInvokes: Array<LooseScopedInvoke<S, O, R>> = []
    const scopedInvokesByName: Record<string, LooseScopedInvoke<S, O, R>> = {}
    if (rawScopedInvokes) {
      for (const [name, builder] of Object.entries(rawScopedInvokes)) {
        if (!builder) continue
        if (states[name]?.invoke) {
          throw new Error(
            `Top-level invoke "${name}" collides with per-state invoke on state "${name}"`,
          )
        }
        const compiled: LooseScopedInvoke<S, O, R> = { ...builder((cfg) => cfg), name }
        scopedInvokes.push(compiled)
        scopedInvokesByName[name] = compiled
      }
    }

    const scopedRuns: Array<LooseScopedRun<S, E, R>> = []
    if (rawScopedRuns) {
      for (const [name, entry] of Object.entries(rawScopedRuns)) {
        if (!entry) continue
        const cfg = typeof entry === "function" ? entry((c) => c) : entry
        scopedRuns.push({ ...cfg, name })
      }
    }

    const scopedAfters: Array<LooseScopedAfter<S, O>> = []
    const scopedAftersByName: Record<string, LooseScopedAfter<S, O>> = {}
    if (rawScopedAfters) {
      for (const [name, entry] of Object.entries(rawScopedAfters)) {
        if (!entry) continue
        const cfg = typeof entry === "function" ? entry((c) => c) : entry
        const compiled: LooseScopedAfter<S, O> = { ...cfg, name }
        scopedAfters.push(compiled)
        scopedAftersByName[name] = compiled
      }
    }

    const graph = Object.fromEntries(Object.entries(states).map(([tag, node]) => [tag, node.to]))

    const resolveScopedItem = (
      entry: {
        readonly items?: (state: S) => ReadonlyArray<unknown>
        readonly key?: (a: unknown, b?: unknown) => unknown
      },
      state: S,
      triggerKey: string | number | undefined,
      triggerItem: unknown,
    ): { readonly found: boolean; readonly item: unknown } => {
      if (!entry.items) return { found: true, item: undefined }
      const list = entry.items(state)
      if (triggerKey !== undefined && entry.key) {
        for (const candidate of list) {
          if (toItemKey(entry.key(candidate, state)) === triggerKey) {
            return { found: true, item: candidate }
          }
        }
        return triggerItem !== undefined
          ? { found: true, item: triggerItem }
          : { found: false, item: undefined }
      }
      if (triggerItem !== undefined) return { found: true, item: triggerItem }
      return { found: false, item: undefined }
    }

    const transitionWithMeta = (
      state: S,
      input: EventInput<Spec["event"]>,
    ): StepMetaResult<S, O> => {
      const node = states[state._tag]
      if (!node) return ignoredMeta
      const event = toEvent(input)
      const handler = node.on[event._tag]
      if (!handler) return ignoredMeta
      return runCollected(
        states,
        node,
        state,
        event._tag,
        (emit) => handler(state, event, emit),
        (next) =>
          Boolean(node.restart?.includes(event._tag)) ||
          Boolean(node.invoke?.restart?.includes(event._tag)) ||
          Boolean(node.run?.restart?.includes(event._tag)) ||
          Boolean(node.after?.restart?.includes(event._tag)) ||
          keyChanged(node.invoke?.key, state, next) ||
          keyChanged(node.run?.key, state, next) ||
          keyChanged(node.after?.key, state, next),
      )
    }

    const runDoneOrFailWithMeta = (
      state: S,
      kind: "done" | "fail",
      payload: unknown,
      name?: string,
      key?: string | number,
      itemArg?: unknown,
    ): StepMetaResult<S, O> => {
      const node = states[state._tag]
      if (!node) return ignoredMeta
      if (name === undefined) {
        const inv = node.invoke
        if (!inv || !isEnabled(inv.when, state)) return ignoredMeta
        return runCollected(
          states,
          node,
          state,
          kind,
          (emit) =>
            kind === "done" ? inv.done(state, payload, emit) : inv.fail(state, payload, emit),
          () => true,
        )
      }
      const entry = scopedInvokesByName[name]
      if (!entry || !inFrom(entry.from, state._tag) || !isEnabled(entry.when, state)) {
        return ignoredMeta
      }
      if (entry.items) {
        const resolved = resolveScopedItem(entry, state, key, itemArg)
        if (!resolved.found) return ignoredMeta
        return runCollected(
          states,
          node,
          state,
          `${kind}:${name}`,
          (emit) =>
            kind === "done"
              ? entry.done(state, payload, resolved.item, emit)
              : entry.fail(state, payload, resolved.item, emit),
          () => true,
        )
      }
      return runCollected(
        states,
        node,
        state,
        `${kind}:${name}`,
        (emit) =>
          kind === "done" ? entry.done(state, payload, emit) : entry.fail(state, payload, emit),
        () => true,
      )
    }

    const runAfterWithMeta = (
      state: S,
      name?: string,
      key?: string | number,
      itemArg?: unknown,
    ): StepMetaResult<S, O> => {
      const node = states[state._tag]
      if (!node) return ignoredMeta
      if (name === undefined) {
        const aft = node.after
        if (!aft || !isEnabled(aft.when, state) || resolveSchedule(aft, state) === undefined) {
          return ignoredMeta
        }
        return runCollected(
          states,
          node,
          state,
          "after",
          (emit) => aft.to(state, emit),
          () => true,
        )
      }
      const entry = scopedAftersByName[name]
      if (!entry || !inFrom(entry.from, state._tag) || !isEnabled(entry.when, state)) {
        return ignoredMeta
      }
      if (entry.items) {
        const resolved = resolveScopedItem(entry, state, key, itemArg)
        if (!resolved.found || resolveSchedule(entry, resolved.item, state) === undefined) {
          return ignoredMeta
        }
        return runCollected(
          states,
          node,
          state,
          `after:${name}`,
          (emit) => entry.to(state, resolved.item, emit),
          () => true,
        )
      }
      if (resolveSchedule(entry, state) === undefined) return ignoredMeta
      return runCollected(
        states,
        node,
        state,
        `after:${name}`,
        (emit) => entry.to(state, emit),
        () => true,
      )
    }

    const stepWithMeta = (state: S, trigger: Trigger<E>): StepMetaResult<S, O> => {
      switch (trigger._tag) {
        case "event":
          return transitionWithMeta(state, trigger.event)
        case "done":
          return runDoneOrFailWithMeta(
            state,
            "done",
            trigger.result,
            trigger.name,
            trigger.key,
            trigger.item,
          )
        case "fail":
          return runDoneOrFailWithMeta(
            state,
            "fail",
            trigger.error,
            trigger.name,
            trigger.key,
            trigger.item,
          )
        case "after":
          return runAfterWithMeta(state, trigger.name, trigger.key, trigger.item)
      }
    }

    const transition = (state: S, input: EventInput<Spec["event"]>): Step<S, O> =>
      transitionWithMeta(state, input).step
    const step = (state: S, trigger: Trigger<E>): Step<S, O> => stepWithMeta(state, trigger).step
    const done = (state: S, result: unknown): Step<S, O> =>
      runDoneOrFailWithMeta(state, "done", result).step
    const fail = (state: S, error: unknown): Step<S, O> =>
      runDoneOrFailWithMeta(state, "fail", error).step
    const after = (state: S, name?: string): Step<S, O> => runAfterWithMeta(state, name).step

    return {
      initial: definition.initial,
      // `fromEntries` drops the keys, which are exactly the tags `G` maps.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      graph: graph as never,
      // Runtime `transition`, `done`, `fail`, and `after` return only reachable states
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
      step,
      run: (state: S, scope: Scope<E, R>) => {
        const node = states[state._tag]
        if (!node?.run || !isEnabled(node.run.when, state)) return Promise.resolve()
        const typedScope = scope as {
          readonly deps?: R
          readonly send: (event: EventInput<E>) => void
          readonly signal: AbortSignal
        }
        return runActivity(() => node.run!.start(state, typedScope), node.run.catch, typedScope)
      },
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      [compiledSymbol]: {
        states,
        scopedInvokes,
        scopedInvokesByName,
        scopedRuns,
        scopedAfters,
        scopedAftersByName,
        stepWithMeta,
      } as unknown as CompiledMachine,
    }
  }
