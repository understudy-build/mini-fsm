export type Tagged = { readonly _tag: string }

/** Narrows a tagged union `U` to the variant(s) whose `_tag` matches `K`. */
export type Variant<U extends Tagged, K extends U["_tag"]> = Extract<U, { readonly _tag: K }>

/** Narrows `state` to the listed tag variant(s). */
export const matches = <S extends Tagged, const K extends S["_tag"]>(
  state: S,
  ...tags: ReadonlyArray<K>
): state is Variant<S, K> => tags.some((tag) => tag === state._tag)

type MatchResult<U extends Tagged, Handlers> = Handlers[U["_tag"] & keyof Handlers] extends (
  ...args: ReadonlyArray<never>
) => infer R
  ? R
  : never

/** Exhaustively branches on a `Tagged` union by `_tag`, returning the union of all arm results. */
export const match = <
  U extends Tagged,
  Handlers extends { readonly [K in U["_tag"]]: (variant: Variant<U, K>) => unknown },
>(
  value: U,
  handlers: Handlers & { readonly [K in Exclude<keyof Handlers, U["_tag"]>]: never },
): MatchResult<U, Handlers> => {
  // Indexed by `value._tag`, guaranteed to match a key in the exhaustive handler map.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const map = handlers as unknown as Readonly<
    Record<string, (variant: U) => MatchResult<U, Handlers>>
  >
  return map[value._tag]!(value)
}

/** Event tags whose union member has no properties other than `_tag`. */
export type BareEventTag<E extends Tagged> = {
  readonly [K in E["_tag"]]: Exclude<keyof Variant<E, K>, "_tag"> extends never ? K : never
}[E["_tag"]]

/** Either a full event object `E`, or a bare tag string for payloadless events. */
export type EventInput<E extends Tagged> = E | BareEventTag<E>

/** Initial state value or lazy initializer evaluated once when no saved state loads. */
export type InitialInput<S extends Tagged> = S | (() => S)

/** Named type parameters for `machine<Spec>()`: `state` and `event` are required; `output` and `deps` are optional. */
export type MachineSpec = {
  readonly state: Tagged
  readonly event: Tagged
  readonly output?: Tagged
  readonly deps?: object
}

type SpecOutput<Spec extends MachineSpec> = [Spec["output"]] extends [Tagged]
  ? Exclude<Spec["output"], undefined>
  : never

type SpecDeps<Spec extends MachineSpec> = "deps" extends keyof Spec
  ? Exclude<Spec["deps"], undefined> extends (...args: ReadonlyArray<never>) => unknown
    ? never
    : Exclude<Spec["deps"], undefined>
  : never

/** Extracts the `State` union from a `Machine` or `Actor`. */
export type StateOf<M> = M extends { readonly initial: infer S extends Tagged } ? S : never

/** Extracts the `Event` union from a `Machine` or `Actor`. */
export type EventOf<M> = M extends {
  readonly transition: (state: never, event: infer E) => unknown
}
  ? Extract<E, Tagged>
  : M extends { readonly send: (event: infer E) => void }
    ? Extract<E, Tagged>
    : never

/** Extracts the `Output` union from a `Machine` (`never` when the machine emits no outputs). */
export type OutputOf<M> = M extends {
  readonly transition: (state: never, event: never) => Step<Tagged, infer O extends Tagged>
}
  ? O
  : never

declare const invokeResultBrand: unique symbol
declare const machineInvokesBrand: unique symbol
declare const machineDepsBrand: unique symbol
declare const sameStateBrand: unique symbol

type SameState<From extends string> = { readonly _tag: From; readonly [sameStateBrand]: true }

/** Extracts the `Deps` type from a `Machine` (`never` when the machine declares no deps). */
export type DepsOf<M> = M extends { readonly [machineDepsBrand]?: () => infer R } ? R : never

// oxlint-disable-next-line typescript/no-generated-empty-object-type
type EmptyRecord = Record<never, never>

/** Extracts the map of `{ [stateTag]: InvokeResult }` from a `Machine`. */
export type InvokesOf<M> = M extends { readonly [machineInvokesBrand]?: () => infer Inv }
  ? Inv extends Record<string, unknown>
    ? Inv
    : EmptyRecord
  : EmptyRecord

/** What a state's `invoke.run` gets. `signal` aborts when leaving the state or on unsubscribe. */
export type InvokeScope<R = never> = [R] extends [never]
  ? { readonly signal: AbortSignal }
  : { readonly deps: R; readonly signal: AbortSignal }

/** What a state's `run` activity gets. `signal` aborts when the machine leaves the state. */
export type Scope<E extends Tagged, R = never> = [R] extends [never]
  ? { readonly send: (event: EventInput<E>) => void; readonly signal: AbortSignal }
  : {
      readonly deps: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    }

/** For each state tag, the other states it may move to. Staying in the same tag is always allowed. */
export type Graph<S extends Tagged> = {
  readonly [K in S["_tag"]]: ReadonlyArray<Exclude<S["_tag"], K>>
}

/** A handler's third argument when the machine declares an `output` type `O`. */
export type Emit<O> = {
  /**
   * Queues `output` as a one-shot output of this transition, such as a toast, analytics event,
   * focus move, or outbox message. Pure transition methods collect it into `step.outputs` and run
   * none of it; the actor passes it to `onOutput` once per step, after listeners see the new state
   * and before the next state's activity or timer starts. A guard that returns `state` still emits
   * its outputs.
   *
   * Outputs never run on restore, on subscribe, in `verify` or in `can`, and a step that throws
   * `IllegalTransition` drops them. Call `emit` while the handler runs: a later call throws.
   */
  (output: O): void
}

/**
 * What one transition did. `ignored`: the state has no handler for it. `refused`: a guard returned
 * `state`. `stayed`: the machine kept its tag and its running activity/timer. `entered`: the
 * machine entered a state (or restarted its activity/timer via `restart` or `key`).
 */
export type Step<S extends Tagged, O = never> =
  | { readonly _tag: "ignored" }
  | { readonly _tag: "refused"; readonly outputs: ReadonlyArray<O> }
  | { readonly _tag: "stayed"; readonly state: S; readonly outputs: ReadonlyArray<O> }
  | { readonly _tag: "entered"; readonly state: S; readonly outputs: ReadonlyArray<O> }

/** What caused a step observed by `onStep`. */
export type Trigger<E extends Tagged> =
  | { readonly _tag: "event"; readonly event: E }
  | { readonly _tag: "done"; readonly result: unknown }
  | { readonly _tag: "fail"; readonly error: unknown }
  | { readonly _tag: "after"; readonly ms: number }

export type StepRecord<S extends Tagged, E extends Tagged, O = never> = {
  readonly prev: S
  readonly trigger: Trigger<E>
  readonly step: Step<S, O>
}

/** Handles emitted outputs either with one function or an exhaustive map keyed by `_tag`. */
export type OutputHandler<O extends Tagged> =
  | ((output: O) => void)
  | { readonly [K in O["_tag"]]: (output: Variant<O, K>) => void }

type StateHandler<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
  T extends E["_tag"],
> = [O] extends [never]
  ? (state: Variant<S, K>, event: Variant<E, T>) => Variant<S, K | To[number]>
  : (state: Variant<S, K>, event: Variant<E, T>, emit: Emit<O>) => Variant<S, K | To[number]>

type AfterHandler<
  S extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
> = [O] extends [never]
  ? (state: Variant<S, K>) => Variant<S, K | To[number]>
  : (state: Variant<S, K>, emit: Emit<O>) => Variant<S, K | To[number]>

export type AfterConfig<
  S extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
> = {
  /** Delay in milliseconds, static or derived from the entered state (`undefined` skips the timer). */
  readonly ms: number | ((state: Variant<S, K>) => number | undefined)
  /** Transition to run when the timer fires. */
  readonly to: AfterHandler<S, O, K, To>
  /** When `key` changes on a same-tag update, the timer resets (useful for debouncing). */
  readonly key?: (state: Variant<S, K>) => unknown
}

type InvokeDone<S extends Tagged, Out extends Tagged, O extends Tagged, A> = [O] extends [never]
  ? (state: S, result: NoInfer<A>) => Out
  : (state: S, result: NoInfer<A>, emit: Emit<O>) => Out

type InvokeFail<S extends Tagged, Out extends Tagged, O extends Tagged> = [O] extends [never]
  ? (state: S, error: unknown) => Out
  : (state: S, error: unknown, emit: Emit<O>) => Out

export type InvokeConfig<S extends Tagged, Out extends Tagged, O extends Tagged, R, A> = {
  readonly run: (state: S, scope: InvokeScope<R>) => Promise<A>
  readonly done: InvokeDone<S, Out, O, A>
  readonly fail: InvokeFail<S, Out, O>
  /** When `key` changes on a same-tag `on` update, the in-flight invoke aborts and restarts. */
  readonly key?: (state: S) => unknown
  /** Defaults to `true`. Set to `false` so an in-flight mutation settles even after unmount. */
  readonly abortOnUnsubscribe?: boolean
}

export type InvokeDef<A> = {
  readonly [invokeResultBrand]: () => A
}

export type InvokeBuilder<S extends Tagged, Out extends Tagged, O extends Tagged, R> = <A>(
  config: InvokeConfig<S, Out, O, R, A>,
) => InvokeDef<A>

/** Tags allowed as targets by every state in `From` (De Morgan intersection of `K | G[K]`). */
type CommonTargets<S extends Tagged, G extends Graph<S>, From extends S["_tag"]> = Exclude<
  S["_tag"],
  { readonly [K in From]: Exclude<S["_tag"], K | G[K][number]> }[From]
>

type ScopedHandle<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  G extends Graph<S>,
  From extends S["_tag"],
  T extends E["_tag"],
> = [O] extends [never]
  ? (
      state: Variant<S, From> & SameState<From>,
      event: Variant<E, T>,
    ) => SameState<From> | Variant<S, NoInfer<CommonTargets<S, G, From>>>
  : (
      state: Variant<S, From> & SameState<From>,
      event: Variant<E, T>,
      emit: Emit<O>,
    ) => SameState<From> | Variant<S, NoInfer<CommonTargets<S, G, From>>>

type ScopedFrom<S extends Tagged> = "*" | ReadonlyArray<S["_tag"]>

type ScopedMap<S extends Tagged, E extends Tagged> = {
  readonly [T in E["_tag"]]?: ScopedFrom<S>
}

type Node<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  R,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
  InvResult,
> = {
  /** The other states this one may move to. `[]` marks a final state. */
  readonly to: To
  /**
   * Each handler takes the current state and the event and returns the next state. Returning
   * `state` refuses the event. Keep handlers pure, because `verify` and `can` call them too;
   * queue one-shot effects through `emit` when the machine declares an `output` type.
   */
  readonly on?: { readonly [T in E["_tag"]]?: StateHandler<S, E, O, K, To, T> }
  /** Optional declarative timer scoped to being in this state. Can coexist with `invoke` or `run`. */
  readonly after?: AfterConfig<S, O, K, To>
} & (
  | {
      readonly invoke?: never
      readonly run?: never
      readonly catch?: never
      readonly restart?: ReadonlyArray<E["_tag"]>
    }
  | {
      /**
       * Single-shot async work scoped to this state. Settling runs `done` or `fail` through the
       * state that started it, dropping late settlements once the state is exited.
       */
      readonly invoke: (
        task: InvokeBuilder<Variant<S, K>, Variant<S, K | To[number]>, O, R>,
      ) => InvokeDef<InvResult>
      readonly run?: never
      readonly catch?: never
      readonly restart?: never
    }
  | {
      readonly invoke?: never
      /**
       * Multi-event ongoing activity (such as a stream, upload progress, WebSocket, or observer).
       * Runs on enter/restore once subscribed, aborts `signal` on exit or last unsubscribe, and
       * reports events via `send`.
       */
      readonly run: (state: Variant<S, K>, scope: Scope<E, R>) => void | Promise<void>
      /** Turns an error thrown or rejected by `run` into an event. Without it, the error is unhandled. */
      readonly catch?: (error: unknown) => E
      /** Events whose same-tag result restarts `run`. Any other same-tag result keeps it running. */
      readonly restart?: ReadonlyArray<E["_tag"]>
    }
)

type ExtractInvokes<S extends Tagged, Inv> = {
  readonly [
    K in keyof Inv & S["_tag"] as [Inv[K]] extends [never]
      ? never
      : unknown extends Inv[K]
        ? never
        : K
  ]: Inv[K]
}

type FromTags<S extends Tagged, Entry> = Entry extends "*"
  ? S["_tag"]
  : Entry extends ReadonlyArray<S["_tag"]>
    ? Entry[number]
    : never

export type Definition<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  R,
  G extends Graph<S>,
  F extends ScopedMap<S, E>,
  Inv extends { readonly [K in S["_tag"]]?: unknown },
> = {
  readonly initial: S
  /**
   * Shared handlers scoped to an explicit `from` list of state tags. A state's own `on` overrides
   * a scoped handler for the same event. Return types are checked against every state in `from`.
   */
  readonly on?: {
    readonly [T in keyof F & E["_tag"]]?: {
      readonly from: F[T]
      readonly handle: ScopedHandle<S, E, O, G, FromTags<S, F[T]>, T>
    }
  }
  /** Every state tag must appear, so adding a state to the union fails the build until it is handled. */
  readonly states: {
    readonly [K in keyof G & S["_tag"]]: Node<
      S,
      E,
      O,
      R,
      K,
      G[K],
      // oxlint-disable-next-line typescript/no-explicit-any
      K extends keyof Inv ? Inv[K] : any
    >
  } & {
    readonly [K in keyof Inv]?: {
      readonly invoke?: (...args: ReadonlyArray<never>) => InvokeDef<Inv[K]>
    }
  }
}

export type Machine<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  G extends Graph<S> = Graph<S>,
  Inv extends Record<string, unknown> = Record<string, unknown>,
> = {
  readonly initial: S
  readonly graph: G
  /**
   * Pure: collects what handlers queue with `emit` into `step.outputs` and runs none of it.
   * Throws `IllegalTransition` when a handler returns a state its `to` does not list.
   */
  readonly transition: <Current extends S>(
    state: Current,
    event: EventInput<E>,
  ) => Step<Variant<S, Current["_tag"] | G[Current["_tag"]][number]>, O>
  /**
   * Whether `event` would change `state`: false when the state has no handler for it or a guard
   * returns `state`. Use it to disable the control that sends the event. Runs no outputs.
   */
  readonly can: (state: S, event: EventInput<E>) => boolean
  /** Pure: applies the state's `invoke.done` handler without running effects. */
  readonly done: (state: S, result: unknown) => Step<S, O>
  /** Pure: applies the state's `invoke.fail` handler without running effects. */
  readonly fail: (state: S, error: unknown) => Step<S, O>
  /** Pure: applies the state's `after.to` handler without running effects. */
  readonly after: (state: S) => Step<S, O>
  /**
   * Runs the state's `run` activity and returns a Promise that settles when it finishes. Errors
   * become events through `catch`, or reject if uncaught and the signal has not aborted.
   */
  readonly run: (state: S, scope: Scope<E, R>) => Promise<void>
  readonly [machineInvokesBrand]?: () => Inv
  readonly [machineDepsBrand]?: () => R
}

export type Actor<S extends Tagged, E extends Tagged> = {
  /** Pre-load initial state, used by SSR/hydration before client storage takes over. */
  readonly initial: S
  readonly get: () => S
  readonly send: (event: EventInput<E>) => void
  /** `machine.can` against the current state (or `at`, when checking a rendered snapshot). */
  readonly can: (event: EventInput<E>, at?: S) => boolean
  /** Svelte store contract: calls `listener` now, then on every change. */
  readonly subscribe: (listener: (state: S) => void) => () => void
  /** Aborts all running activities and timers, including `abortOnUnsubscribe: false` invokes. */
  readonly stop: () => void
}

/**
 * Where an actor loads its first state and saves each new one. `load` may return fewer states than
 * `save` takes, as a schema that leaves out a final state does, so `Saved` can be wider than `S`.
 */
export type Slot<S, Saved = S> = {
  /** The saved state, or undefined when there is none or it no longer decodes. */
  readonly load: () => S | undefined
  readonly save: (state: Saved) => void
  readonly clear?: () => void
}

export type DepsInput<R> = R | (() => R)

export type ActorOptions<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
> = {
  /** Starting state or lazy initializer (also the fallback when `slot` is empty or discards saved data). */
  readonly initial?: InitialInput<S>
  /** Persistence slot loaded once at creation and saved on each committing step. */
  readonly slot?: Slot<S>
  /** Runs for every step, including `ignored` and `refused`, for logging or devtools. */
  readonly onStep?: (record: StepRecord<S, E, O>) => void
} & ([O] extends [never]
  ? { readonly onOutput?: never }
  : {
      /** Runs each one-shot output emitted by a handler, once per step, in queue order. */
      readonly onOutput: OutputHandler<O>
    }) &
  ([R] extends [never]
    ? { readonly deps?: never }
    : {
        /** Runtime dependencies passed to `invoke.run` and `run`. Accepts an object or getter. */
        readonly deps: DepsInput<R>
      })

type NeedsOptions<O extends Tagged, R> = [O] extends [never]
  ? [R] extends [never]
    ? false
    : true
  : true

export type ActorArgs<S extends Tagged, E extends Tagged, O extends Tagged = never, R = never> =
  NeedsOptions<O, R> extends true
    ? [options: NoInfer<ActorOptions<S, E, O, R>>]
    : [options?: NoInfer<ActorOptions<S, E, O, R>>]

/** A handler returned a state its `to` does not list. Typed code cannot reach it; casts and JS can. */
export class IllegalTransition extends Error {
  readonly _tag = "IllegalTransition"
  override readonly name = "IllegalTransition"
  readonly from: string
  readonly to: string
  readonly trigger: string

  constructor(from: string, to: string, trigger: string) {
    super(`${from} cannot move to ${to} on ${trigger}`)
    this.from = from
    this.to = to
    this.trigger = trigger
  }
}

type LooseHandler<S extends Tagged, E extends Tagged, O> = (state: S, event: E, emit: Emit<O>) => S

type LooseInvoke<S extends Tagged, O, R> = {
  readonly run: (
    state: S,
    scope: { readonly deps?: R; readonly signal: AbortSignal },
  ) => Promise<unknown>
  readonly done: (state: S, result: unknown, emit: Emit<O>) => S
  readonly fail: (state: S, error: unknown, emit: Emit<O>) => S
  readonly key?: (state: S) => unknown
  readonly abortOnUnsubscribe?: boolean
}

type LooseAfter<S extends Tagged, O> = {
  readonly ms: number | ((state: S) => number | undefined)
  readonly to: (state: S, emit: Emit<O>) => S
  readonly key?: (state: S) => unknown
}

type LooseNode<S extends Tagged, E extends Tagged, O, R> = {
  readonly to: ReadonlyArray<string>
  readonly on?: Readonly<Record<string, LooseHandler<S, E, O> | undefined>>
  readonly restart?: ReadonlyArray<string>
  readonly invoke?: (
    task: (cfg: LooseInvoke<S, O, R>) => LooseInvoke<S, O, R>,
  ) => LooseInvoke<S, O, R>
  readonly after?: LooseAfter<S, O>
  readonly run?: (
    state: S,
    scope: {
      readonly deps?: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    },
  ) => void | Promise<void>
  readonly catch?: (error: unknown) => E
}

type LooseScoped<S extends Tagged, E extends Tagged, O> = {
  readonly from: "*" | ReadonlyArray<string>
  readonly handle: LooseHandler<S, E, O>
}

type CompiledNode<S extends Tagged, E extends Tagged, O, R> = Omit<
  LooseNode<S, E, O, R>,
  "invoke"
> & {
  readonly invoke?: LooseInvoke<S, O, R> | undefined
}

type CompiledMachine = {
  readonly states: Readonly<Record<string, CompiledNode<Tagged, Tagged, Tagged, unknown>>>
}

const compiled = new WeakMap<object, CompiledMachine>()
const ignoredStep: Step<never> = { _tag: "ignored" }
const keyChanged = <S>(key: ((state: S) => unknown) | undefined, prev: S, next: S): boolean =>
  Boolean(key && !Object.is(key(prev), key(next)))
const matchesFrom = (from: "*" | ReadonlyArray<string>, tag: string): boolean =>
  from === "*" || from.includes(tag)
const resolveDelay = <S extends Tagged, O>(after: LooseAfter<S, O>, state: S): number | undefined =>
  typeof after.ms === "function" ? after.ms(state) : after.ms
const toEvent = <E extends Tagged>(input: EventInput<E>): E =>
  // A string input is always a bare tag for a payloadless event in `E`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  (typeof input === "string" ? { _tag: input } : input) as E

const runCollected = <S extends Tagged, O>(
  node: { readonly to: ReadonlyArray<string> },
  prev: S,
  trigger: string,
  compute: (emit: Emit<O>) => S,
  restartActivity: (next: S) => boolean,
): Step<S, O> => {
  const outputs: Array<O> = []
  let open = true
  let next: S
  try {
    next = compute((output) => {
      if (!open) throw new Error("`emit` was called once its handler returned")
      outputs.push(output)
    })
  } finally {
    open = false
  }
  if (next === prev) return { _tag: "refused", outputs }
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
      if (node.restart) {
        for (const eventTag of node.restart) {
          const scoped = scopedOn?.[eventTag]
          if (!node.on?.[eventTag] && !(scoped && matchesFrom(scoped.from, tag))) {
            throw new Error(
              `State "${tag}" lists "${eventTag}" in \`restart\`, but has no handler for it`,
            )
          }
        }
      }
      states[tag] = {
        ...node,
        invoke: node.invoke ? node.invoke((cfg) => cfg) : undefined,
      }
    }

    const graph = Object.fromEntries(Object.entries(states).map(([tag, node]) => [tag, node.to]))

    const transition = (state: S, input: EventInput<E>): Step<S, O> => {
      const node = states[state._tag]
      if (!node) return ignoredStep
      const event = toEvent(input)
      const scoped = scopedOn?.[event._tag]
      const handler =
        node.on?.[event._tag] ??
        (scoped && matchesFrom(scoped.from, state._tag) ? scoped.handle : undefined)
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

    const fsm = {
      initial: definition.initial,
      // `fromEntries` drops the keys, which are exactly the tags `G` maps.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      graph: graph as never,
      // Runtime `transition` returns only `K | G[K][number]` (enforced by types and `IllegalTransition`).
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      transition: transition as never,
      // `stayed` or `entered`.
      can: (state: S, event: EventInput<E>) => "state" in transition(state, event),
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      done: done as never,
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
    }

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    compiled.set(fsm, { states } as unknown as CompiledMachine)
    return fsm
  }

const dispatchOutput = <O extends Tagged>(handler: OutputHandler<O>, output: O) => {
  if (typeof handler === "function") {
    handler(output)
    return
  }
  // Indexed by `output._tag`, which is guaranteed to match a key in the exhaustive handler map.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const map = handler as unknown as Readonly<Record<string, ((value: O) => void) | undefined>>
  map[output._tag]?.(output)
}

const resolveDeps = <R>(input: DepsInput<R> | undefined): R | undefined =>
  // `MachineSpec["deps"]` excludes functions, so a function here is always a `() => R` getter.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  typeof input === "function" ? (input as () => R)() : input

const reportAsyncError = (error: unknown) => {
  queueMicrotask(() => {
    throw error
  })
}

type QueueItem<E extends Tagged> = {
  readonly trigger: Trigger<E>
  readonly stale?: () => boolean
}

/**
 * Activities and timers run only while someone subscribes: the first subscriber starts the current
 * state's work, and the last unsubscribe clears timers and aborts activities (unless an `invoke`
 * sets `abortOnUnsubscribe: false`, in which case that single invoke finishes and commits without
 * starting subsequent work). An actor nobody subscribes to is inert, so React StrictMode and SSR
 * have no side effects.
 */
export const actor = <S extends Tagged, E extends Tagged, O extends Tagged = never, R = never>(
  fsm: Machine<S, E, O, R>,
  ...[options]: ActorArgs<S, E, O, R>
): Actor<S, E> => {
  const meta = compiled.get(fsm)
  const slot = options?.slot
  const onStep = options?.onStep
  const onOutput = options?.onOutput
  const depsInput = options?.deps
  let resolvedInitial: S | undefined
  const getInitial = (): S => {
    if (resolvedInitial === undefined) {
      const init = options?.initial
      resolvedInitial = typeof init === "function" ? init() : (init ?? fsm.initial)
    }
    return resolvedInitial
  }

  let state = slot?.load() ?? getInitial()
  let running: { readonly controller: AbortController; readonly detach: boolean } | undefined
  let timer:
    | { readonly id: ReturnType<typeof setTimeout>; readonly token: { cancelled: boolean } }
    | undefined
  const listeners = new Set<(state: S) => void>()
  const queue: Array<QueueItem<E>> = []

  const nodeFor = (s: S) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    meta?.states[s._tag] as CompiledNode<S, E, O, R> | undefined

  const clearTimer = () => {
    if (!timer) return
    timer.token.cancelled = true
    clearTimeout(timer.id)
    timer = undefined
  }

  const leaveActivity = (force: boolean) => {
    if (!running || (!force && running.detach)) return
    running.controller.abort()
    running = undefined
  }

  const startActivity = () => {
    const node = nodeFor(state)
    if (!node?.invoke && !node?.run) return
    const controller = new AbortController()
    const isAborted = () => controller.signal.aborted
    const deps = resolveDeps(depsInput)
    if (node.invoke) {
      const inv = node.invoke
      const handle = { controller, detach: inv.abortOnUnsubscribe === false }
      running = handle
      const scope =
        deps !== undefined ? { deps, signal: controller.signal } : { signal: controller.signal }
      const settle = (trigger: Trigger<E>) => {
        if (controller.signal.aborted) return
        if (running === handle) running = undefined
        try {
          enqueue(trigger, isAborted)
        } catch (error) {
          reportAsyncError(error)
        }
      }
      let promise: Promise<unknown>
      try {
        promise = Promise.resolve(inv.run(state, scope))
      } catch (error) {
        promise = Promise.reject(error)
      }
      void promise.then(
        (result) => settle({ _tag: "done", result }),
        (error: unknown) => settle({ _tag: "fail", error }),
      )
      return
    }
    running = { controller, detach: false }
    const sendFromRun = (input: EventInput<E>) => {
      if (controller.signal.aborted) return
      try {
        enqueue({ _tag: "event", event: toEvent(input) }, isAborted)
      } catch (error) {
        // A listener or handler bug is not the activity failing: report it instead of reaching `catch`.
        reportAsyncError(error)
      }
    }
    // `deps` is present iff `R` is declared on the machine, matching `Scope<E, R>`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const scope = (
      deps !== undefined
        ? { deps, send: sendFromRun, signal: controller.signal }
        : { send: sendFromRun, signal: controller.signal }
    ) as Scope<E, R>
    void fsm.run(state, scope)
  }

  const startTimer = () => {
    const after = nodeFor(state)?.after
    if (!after) return
    const ms = resolveDelay(after, state)
    if (ms === undefined) return
    const token = { cancelled: false }
    timer = {
      id: setTimeout(() => {
        if (token.cancelled) return
        timer = undefined
        enqueue({ _tag: "after", ms }, () => token.cancelled)
      }, ms),
      token,
    }
  }

  const ensureStarted = () => {
    if (listeners.size === 0) return
    if (!running) startActivity()
    if (!timer) startTimer()
  }

  // Leave, commit, save, observe, notify, run outputs, then start: listeners never see a state
  // its activity has not settled into, outputs see the committed state, and an activity never
  // starts for a state listeners have not seen. A refused step only runs `onStep` and `onOutput`.
  const runStep = (trigger: Trigger<E>) => {
    const prev = state
    const prevNode = nodeFor(prev)
    const result =
      trigger._tag === "event"
        ? fsm.transition(prev, trigger.event)
        : trigger._tag === "done"
          ? fsm.done(prev, trigger.result)
          : trigger._tag === "fail"
            ? fsm.fail(prev, trigger.error)
            : fsm.after(prev)

    if (result._tag === "ignored") {
      onStep?.({ prev, trigger, step: result })
      return
    }

    if (result._tag !== "refused") {
      const next = result.state
      if (next._tag !== prev._tag) {
        leaveActivity(true)
        clearTimer()
      } else {
        if (
          trigger._tag === "event" &&
          (prevNode?.restart?.includes(trigger.event._tag) ||
            keyChanged(prevNode?.invoke?.key, prev, next))
        ) {
          leaveActivity(true)
        }
        if (
          prevNode?.after &&
          (keyChanged(prevNode.after.key, prev, next) ||
            resolveDelay(prevNode.after, next) === undefined)
        ) {
          clearTimer()
        }
      }
    }

    try {
      if (result._tag !== "refused") {
        state = result.state
        slot?.save(state)
      }
      onStep?.({ prev, trigger, step: result })
      if (result._tag !== "refused") {
        for (const listener of listeners) listener(state)
      }
      if (onOutput) {
        for (const output of result.outputs) dispatchOutput(onOutput, output)
      }
    } finally {
      if (result._tag !== "refused") ensureStarted()
    }
  }

  // Run to completion: a send from inside an activity, listener, or output waits for the current
  // step. Checks `stale` again on dequeue so late queued work drops.
  const enqueue = (trigger: Trigger<E>, stale?: () => boolean) => {
    queue.push(stale ? { trigger, stale } : { trigger })
    if (queue.length > 1) return
    try {
      while (queue.length > 0) {
        const current = queue[0]!
        if (!current.stale?.()) runStep(current.trigger)
        queue.shift()
      }
    } finally {
      queue.length = 0
    }
  }

  const send = (input: EventInput<E>) => enqueue({ _tag: "event", event: toEvent(input) })

  const subscribe = (listener: (state: S) => void) => {
    const entry = (next: S) => listener(next)
    // Call first: a throwing listener is never added, and it sees the state its activity starts from.
    entry(state)
    listeners.add(entry)
    // A step in progress starts the activity/timer itself, once its listeners and outputs have run.
    if (queue.length === 0) ensureStarted()
    return () => {
      listeners.delete(entry)
      if (listeners.size === 0) {
        clearTimer()
        leaveActivity(false)
      }
    }
  }

  const stop = () => {
    listeners.clear()
    clearTimer()
    leaveActivity(true)
  }

  return {
    get initial() {
      return getInitial()
    },
    get: () => state,
    send,
    can: (event, at) => fsm.can(at ?? state, event),
    subscribe,
    stop,
  }
}
