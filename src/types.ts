import type { Tagged, Variant } from "./match.ts"

/** Event tags whose union member requires no properties other than `_tag`. */
export type BareEventTag<E extends Tagged> = {
  readonly [K in E["_tag"]]: { readonly _tag: K } extends Variant<E, K> ? K : never
}[E["_tag"]]

/** Either a full event object `E`, or a bare tag string for payloadless events. */
export type EventInput<E extends Tagged> = E | BareEventTag<E>

/** Initial state value or lazy initializer evaluated once when no saved state loads. */
export type InitialInput<S extends Tagged> = S | (() => S)

/** Non-callable object constraint for `MachineSpec["deps"]`, keeping `DepsInput<R>` unambiguous. */
type DepsObject = object & {
  readonly call?: never
  readonly apply?: never
  readonly bind?: never
}

/** Named type parameters for `machine<Spec>()`: `state` and `event` are required; `output` and `deps` are optional. */
export type MachineSpec = {
  readonly state: Tagged
  readonly event: Tagged
  readonly output?: Tagged
  readonly deps?: DepsObject
}

export type SpecOutput<Spec extends MachineSpec> = "output" extends keyof Spec
  ? Exclude<Spec["output"], undefined> extends infer O extends Tagged
    ? O
    : never
  : never

export type SpecDeps<Spec extends MachineSpec> = "deps" extends keyof Spec
  ? Exclude<Spec["deps"], undefined>
  : never

/** Extracts the `State` union from a `Machine` or `Actor`. */
export type StateOf<M> = M extends { readonly initial: infer S extends Tagged } ? S : never

/** Extracts the `Event` union from a `Machine` or `Actor`. */
export type EventOf<M> = M extends {
  readonly transition: (state: never, event: infer E) => unknown
}
  ? Extract<E, Tagged>
  : M extends { readonly send: (event: infer E) => unknown }
    ? Extract<E, Tagged>
    : never

/** Extracts the `Output` union from a `Machine` or `Actor` (`never` when it emits no outputs). */
export type OutputOf<M> = M extends {
  readonly transition: (state: never, event: never) => Step<Tagged, infer O extends Tagged>
}
  ? O
  : M extends {
        readonly waitFor: (
          ...args: ReadonlyArray<never>
        ) => Promise<StepRecord<Tagged, Tagged, infer O extends Tagged>>
      }
    ? O
    : never

declare const invokeResultBrand: unique symbol
declare const machineInvokesBrand: unique symbol
declare const machineInvokeMetaBrand: unique symbol
declare const machineDepsBrand: unique symbol
declare const eachRunBrand: unique symbol
declare const eachAfterBrand: unique symbol
declare const scopedOnRulesBrand: unique symbol

/** Extracts the `Deps` type from a `Machine` (`never` when the machine declares no deps). */
export type DepsOf<M> = M extends { readonly [machineDepsBrand]?: () => infer R } ? R : never

// oxlint-disable-next-line typescript/no-generated-empty-object-type
export type EmptyRecord = Record<never, never>

/** Metadata carried per invoke entry (state-level or scoped) for typed `/verify` samples. */
export type InvokeMeta<A = unknown, S = Tagged, Item = unknown> = {
  readonly result: A
  readonly state: S
  readonly item: Item
}

/** Extracts the map of `{ [invokeKey]: InvokeResult }` from a `Machine`. */
export type InvokesOf<M> = M extends { readonly [machineInvokesBrand]?: () => infer Inv }
  ? 0 extends 1 & Inv
    ? EmptyRecord
    : Inv extends Record<string, unknown>
      ? Inv
      : EmptyRecord
  : EmptyRecord

/** Extracts `{ [invokeKey]: InvokeMeta<Result, State, Item> }` from a `Machine` for `/verify`. */
export type InvokeMetaOf<M> = M extends { readonly [machineInvokeMetaBrand]?: () => infer Meta }
  ? 0 extends 1 & Meta
    ? EmptyRecord
    : Meta extends Record<string, InvokeMeta>
      ? Meta
      : EmptyRecord
  : EmptyRecord

/** Injectable clock for `after` (`ms` and `at`) timers. */
export type Clock = {
  readonly now: () => number
  readonly setTimeout: (callback: () => void, ms: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
}

/** What a state's `invoke.run` gets. `signal` aborts when leaving the state or on unsubscribe. */
export type InvokeScope<R = never> = [R] extends [never]
  ? { readonly signal: AbortSignal }
  : { readonly deps: R; readonly signal: AbortSignal }

/** What a `run` activity gets. `signal` aborts when leaving scope or on unsubscribe. */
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

/** A handler's `emit` callback when the machine declares an `output` type `O`. */
export type Emit<O> = {
  /**
   * Queues `output` as a one-shot output of this transition, such as a toast, analytics event,
   * focus move, or outbox message. Pure transition methods collect it into `step.outputs` and run
   * none of it; the actor passes it to `onOutput` once per step, after listeners see the new state
   * and before the next state's activities or timers start. A guard that refuses still emits its
   * outputs.
   *
   * Outputs never run on restore, on subscribe, in `verify` or in `can`, and a step that throws
   * `IllegalTransition` drops them. Call `emit` while the handler runs: a later call throws.
   */
  (output: O): void
}

/**
 * What one transition did. `ignored`: no handler for the trigger in this state. `refused`: a guard
 * returned `state` (or `undefined`). `stayed`: the machine kept its tag and running effects.
 * `entered`: the machine entered a state (or restarted an effect via `restart`, `key`, or own
 * `done`/`fail`/`after` re-entry).
 */
export type Step<S extends Tagged, O = never> =
  | { readonly _tag: "ignored" }
  | { readonly _tag: "refused"; readonly outputs: ReadonlyArray<O> }
  | { readonly _tag: "stayed"; readonly state: S; readonly outputs: ReadonlyArray<O> }
  | { readonly _tag: "entered"; readonly state: S; readonly outputs: ReadonlyArray<O> }

/** Returned by `actor.send`: the executed `Step`, or `queued` when called re-entrantly mid-step. */
export type SendResult<S extends Tagged, O = never> = Step<S, O> | { readonly _tag: "queued" }

/** What caused a step observed by `onStep` and `waitFor`, or dispatched via `machine.step`. */
export type Trigger<E extends Tagged> =
  | { readonly _tag: "event"; readonly event: E }
  | {
      readonly _tag: "done"
      readonly result: unknown
      readonly name?: string
      readonly key?: string | number
      readonly item?: unknown
    }
  | {
      readonly _tag: "fail"
      readonly error: unknown
      readonly name?: string
      readonly key?: string | number
      readonly item?: unknown
    }
  | {
      readonly _tag: "after"
      readonly ms: number
      readonly name?: string
      readonly key?: string | number
      readonly item?: unknown
    }

export type StepRecord<S extends Tagged, E extends Tagged, O = never> = {
  readonly prev: S
  readonly trigger: Trigger<E>
  readonly step: Step<S, O>
}

/** Runtime context supplied as the second argument to `onOutput` handlers. */
export type OutputMeta = {
  /** `true` while at least one subscriber is attached when this output dispatches. */
  readonly subscribed: boolean
}

/** Handles emitted outputs either with one function or an exhaustive map keyed by `_tag`. */
export type OutputHandler<O extends Tagged> =
  | ((output: O, meta: OutputMeta) => void)
  | { readonly [K in O["_tag"]]: (output: Variant<O, K>, meta: OutputMeta) => void }

type CommonFieldBox<U, K extends keyof U> = (
  U extends unknown ? (x: { readonly v: U[K] }) => void : never
) extends (x: infer Box extends { readonly v: unknown }) => void
  ? Box["v"]
  : never

type CommonFieldKeys<U extends Tagged> = Exclude<keyof U, "_tag">

/**
 * Sound same-tag field patch across every variant in `U`. Only keys present on every variant in
 * `U` (excluding `_tag`) are permitted, and each value must satisfy every variant's type.
 */
export type SameTagPatch<U extends Tagged> = [CommonFieldKeys<U>] extends [never]
  ? never
  : { readonly _tag?: never } & {
      readonly [K in CommonFieldKeys<U>]?: CommonFieldBox<U, K>
    }

/** Tags allowed as targets by every state in `From` (De Morgan intersection of `K | G[K]`). */
type CommonTargets<S extends Tagged, G extends Graph<S>, From extends S["_tag"]> = Exclude<
  S["_tag"],
  { readonly [K in From]: Exclude<S["_tag"], K | G[K][number]> }[From]
>

/** Valid return value for any scoped handler (`on`, scoped `invoke`, scoped `after`). */
export type ScopedReturn<S extends Tagged, G extends Graph<S>, From extends S["_tag"]> =
  | Variant<S, NoInfer<CommonTargets<S, G, From>>>
  | SameTagPatch<Variant<S, From>>
  | undefined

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

type AlwaysHandler<
  S extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
> = [O] extends [never]
  ? (state: Variant<S, K>) => Variant<S, K | To[number]> | undefined
  : (state: Variant<S, K>, emit: Emit<O>) => Variant<S, K | To[number]> | undefined

type AfterHandler<
  S extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
> = [O] extends [never]
  ? (state: Variant<S, K>) => Variant<S, K | To[number]> | undefined
  : (state: Variant<S, K>, emit: Emit<O>) => Variant<S, K | To[number]> | undefined

type AfterSchedule<S> =
  | {
      /** Relative delay in ms (`undefined` or `Infinity` skips; `< 0` or `NaN` throws `RangeError`). */
      readonly ms: number | undefined | ((state: S) => number | undefined)
      readonly at?: never
    }
  | {
      /** Absolute timestamp in ms compared against `clock.now()` (`undefined` or `Infinity` skips; overdue clamps to `0`). */
      readonly at: number | undefined | ((state: S) => number | undefined)
      readonly ms?: never
    }

export type AfterConfig<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
> = AfterSchedule<Variant<S, K>> & {
  /** Transition to run when the timer fires. Returning `state` or `undefined` refuses. */
  readonly to: AfterHandler<S, O, K, To>
  /** Optional boolean gate: timer runs only while `when(state)` is `true`. */
  readonly when?: (state: Variant<S, K>) => boolean
  /** When `key` changes on a same-tag update, the timer resets (useful for debouncing). */
  readonly key?: (state: Variant<S, K>) => unknown
  /** Events whose committed same-tag transition resets this timer without affecting coexisting `run`/`invoke`. */
  readonly restart?: ReadonlyArray<E["_tag"]>
}

type InvokeDone<S extends Tagged, Out, O extends Tagged, A> = [O] extends [never]
  ? (state: S, result: NoInfer<A>) => Out
  : (state: S, result: NoInfer<A>, emit: Emit<O>) => Out

type InvokeFail<S extends Tagged, Out, O extends Tagged> = [O] extends [never]
  ? (state: S, error: unknown) => Out
  : (state: S, error: unknown, emit: Emit<O>) => Out

type EachInvokeDone<S extends Tagged, Out, O extends Tagged, Item, A> = [O] extends [never]
  ? (state: S, result: NoInfer<A>, item: NoInfer<Item>) => Out
  : (state: S, result: NoInfer<A>, item: NoInfer<Item>, emit: Emit<O>) => Out

type EachInvokeFail<S extends Tagged, Out, O extends Tagged, Item> = [O] extends [never]
  ? (state: S, error: unknown, item: NoInfer<Item>) => Out
  : (state: S, error: unknown, item: NoInfer<Item>, emit: Emit<O>) => Out

export type InvokeConfig<S extends Tagged, E extends Tagged, Out, O extends Tagged, R, A> = {
  readonly run: (state: S, scope: InvokeScope<R>) => Promise<A>
  readonly done: InvokeDone<S, Out, O, A>
  readonly fail: InvokeFail<S, Out, O>
  /** Optional boolean gate: invoke runs only while `when(state)` is `true`. */
  readonly when?: (state: S) => boolean
  /** When `key` changes on a same-tag update, the in-flight invoke aborts and restarts. */
  readonly key?: (state: S) => unknown
  /** Events whose committed same-tag transition aborts and restarts this invoke. */
  readonly restart?: ReadonlyArray<E["_tag"]>
}

export type InvokeDef<A, S = Tagged, Item = never> = {
  readonly [invokeResultBrand]: () => InvokeMeta<A, S, Item>
}

export type InvokeBuilder<S extends Tagged, E extends Tagged, Out, O extends Tagged, R> = <A>(
  config: InvokeConfig<S, E, Out, O, R, A>,
) => InvokeDef<A, S>

export type ScopedFrom<S extends Tagged> = "*" | ReadonlyArray<S["_tag"]>

type FromTags<S extends Tagged, Entry> = Entry extends "*"
  ? S["_tag"]
  : Entry extends ReadonlyArray<S["_tag"]>
    ? Entry[number]
    : never

/**
 * Builder for top-level scoped `invoke` entries: supports both single scoped invokes and dynamic
 * `items` keyed fan-out invokes, inferring `from`, `Item`, and result `A` cleanly.
 */
export type ScopedInvokeBuilder<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  R,
  G extends Graph<S>,
> = {
  <const From extends ScopedFrom<S>, Item, A>(config: {
    readonly from: From
    readonly when?: (state: Variant<S, FromTags<S, From>>) => boolean
    readonly items: (state: Variant<S, FromTags<S, From>>) => ReadonlyArray<Item>
    readonly key: (item: NoInfer<Item>, state: Variant<S, FromTags<S, From>>) => string | number
    readonly restart?: ReadonlyArray<E["_tag"]>
    readonly run: (
      item: NoInfer<Item>,
      state: Variant<S, FromTags<S, From>>,
      scope: InvokeScope<R>,
    ) => Promise<A>
    readonly done: EachInvokeDone<
      Variant<S, FromTags<S, From>>,
      ScopedReturn<S, G, FromTags<S, From>>,
      O,
      Item,
      A
    >
    readonly fail: EachInvokeFail<
      Variant<S, FromTags<S, From>>,
      ScopedReturn<S, G, FromTags<S, From>>,
      O,
      Item
    >
  }): InvokeDef<A, Variant<S, FromTags<S, From>>, Item>
  <const From extends ScopedFrom<S>, A>(config: {
    readonly from: From
    readonly items?: never
    readonly when?: (state: Variant<S, FromTags<S, From>>) => boolean
    readonly key?: (state: Variant<S, FromTags<S, From>>) => unknown
    readonly restart?: ReadonlyArray<E["_tag"]>
    readonly run: (state: Variant<S, FromTags<S, From>>, scope: InvokeScope<R>) => Promise<A>
    readonly done: InvokeDone<
      Variant<S, FromTags<S, From>>,
      ScopedReturn<S, G, FromTags<S, From>>,
      O,
      A
    >
    readonly fail: InvokeFail<
      Variant<S, FromTags<S, From>>,
      ScopedReturn<S, G, FromTags<S, From>>,
      O
    >
  }): InvokeDef<A, Variant<S, FromTags<S, From>>>
}

/**
 * Handler shared across `From` states. Return a target allowed by every state in `From`, a
 * same-tag field patch (`{ field: value }`), or `undefined` to refuse.
 */
type ScopedHandle<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  G extends Graph<S>,
  From extends S["_tag"],
  T extends E["_tag"],
> = [O] extends [never]
  ? (state: Variant<S, From>, event: Variant<E, T>) => ScopedReturn<S, G, From>
  : (state: Variant<S, From>, event: Variant<E, T>, emit: Emit<O>) => ScopedReturn<S, G, From>

export type ScopedOnRuleDef = {
  readonly [scopedOnRulesBrand]: true
}

export type ScopedOnRuleBuilder<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  G extends Graph<S>,
  T extends E["_tag"],
> = <const From extends ScopedFrom<S>>(rule: {
  readonly from: From
  readonly handle: ScopedHandle<S, E, O, G, FromTags<S, From>, T>
}) => ScopedOnRuleDef

export type ScopedMap<E extends Tagged> = {
  readonly [T in E["_tag"]]?: unknown
} & Record<string, unknown>

export type ScopedRunMap = Readonly<Record<string, unknown>>

export type ScopedAfterMap = Readonly<Record<string, unknown>>

export type ScopedRunEntry<S extends Tagged, E extends Tagged, R, From extends S["_tag"]> = {
  readonly from: ScopedFrom<S>
  readonly start: (state: Variant<S, From>, scope: Scope<E, R>) => void | Promise<void>
  readonly when?: (state: Variant<S, From>) => boolean
  readonly key?: (state: Variant<S, From>) => unknown
  readonly restart?: ReadonlyArray<E["_tag"]>
  readonly catch?: (error: unknown) => E
}

export type EachRunDef = {
  readonly [eachRunBrand]: true
}

export type EachRunBuilder<S extends Tagged, E extends Tagged, R> = <
  const From extends ScopedFrom<S>,
  Item,
>(config: {
  readonly from: From
  readonly when?: (state: Variant<S, FromTags<S, From>>) => boolean
  readonly items: (state: Variant<S, FromTags<S, From>>) => ReadonlyArray<Item>
  readonly key: (item: NoInfer<Item>, state: Variant<S, FromTags<S, From>>) => string | number
  readonly restart?: ReadonlyArray<E["_tag"]>
  readonly start: (
    item: NoInfer<Item>,
    state: Variant<S, FromTags<S, From>>,
    scope: Scope<E, R>,
  ) => void | Promise<void>
  readonly catch?: (error: unknown, item: NoInfer<Item>) => E
}) => EachRunDef

type ScopedAfterHandler<
  S extends Tagged,
  O extends Tagged,
  G extends Graph<S>,
  From extends S["_tag"],
> = [O] extends [never]
  ? (state: Variant<S, From>) => ScopedReturn<S, G, From>
  : (state: Variant<S, From>, emit: Emit<O>) => ScopedReturn<S, G, From>

type EachAfterHandler<
  S extends Tagged,
  O extends Tagged,
  G extends Graph<S>,
  From extends S["_tag"],
  Item,
> = [O] extends [never]
  ? (state: Variant<S, From>, item: NoInfer<Item>) => ScopedReturn<S, G, From>
  : (state: Variant<S, From>, item: NoInfer<Item>, emit: Emit<O>) => ScopedReturn<S, G, From>

export type EachAfterDef = {
  readonly [eachAfterBrand]: true
}

export type EachAfterBuilder<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  G extends Graph<S>,
> = <const From extends ScopedFrom<S>, Item>(
  config: {
    readonly from: From
    readonly when?: (state: Variant<S, FromTags<S, From>>) => boolean
    readonly items: (state: Variant<S, FromTags<S, From>>) => ReadonlyArray<Item>
    readonly key: (item: NoInfer<Item>, state: Variant<S, FromTags<S, From>>) => string | number
    readonly restart?: ReadonlyArray<E["_tag"]>
    readonly to: EachAfterHandler<S, O, G, FromTags<S, From>, Item>
  } & (
    | {
        readonly ms:
          | number
          | undefined
          | ((item: NoInfer<Item>, state: Variant<S, FromTags<S, From>>) => number | undefined)
        readonly at?: never
      }
    | {
        readonly at:
          | number
          | undefined
          | ((item: NoInfer<Item>, state: Variant<S, FromTags<S, From>>) => number | undefined)
        readonly ms?: never
      }
  ),
) => EachAfterDef

export type StateRunConfig<S extends Tagged, E extends Tagged, R, K extends S["_tag"]> = {
  readonly start: (state: Variant<S, K>, scope: Scope<E, R>) => void | Promise<void>
  readonly when?: (state: Variant<S, K>) => boolean
  readonly key?: (state: Variant<S, K>) => unknown
  readonly restart?: ReadonlyArray<E["_tag"]>
  readonly catch?: (error: unknown) => E
}

type StateRunInput<S extends Tagged, E extends Tagged, R, K extends S["_tag"]> =
  | ((state: Variant<S, K>, scope: Scope<E, R>) => void | Promise<void>)
  | StateRunConfig<S, E, R, K>

type Node<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  R,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
  InvBox,
> = {
  /** The other states this one may move to. `[]` marks a final state. */
  readonly to: To
  /**
   * When `true`, effects in this state (and chained `detached` states) continue running even after
   * the last subscriber unsubscribes, until leaving detached states or calling `actor.stop()`.
   */
  readonly detached?: boolean
  /**
   * Each handler takes the current state and event and returns the next state. Returning `state`
   * refuses the event. Keep handlers pure; queue one-shot effects through `emit`.
   */
  readonly on?: { readonly [T in E["_tag"]]?: StateHandler<S, E, O, K, To, T> }
  /**
   * Automatic eventless transition evaluated immediately whenever a committing step reaches or
   * updates this state. Return `undefined` (or `state`) to stay.
   */
  readonly always?: AlwaysHandler<S, O, K, To>
  /** Optional declarative timer (`ms` or `at`) scoped to this state. Coexists with `invoke` and `run`. */
  readonly after?: AfterConfig<S, E, O, K, To>
  /**
   * Single-shot async work scoped to this state. Settling runs `done` or `fail` through the state
   * that started it, dropping late settlements on exit. Coexists with `run` and `after`.
   */
  readonly invoke?: (
    task: InvokeBuilder<Variant<S, K>, E, Variant<S, K | To[number]>, O, R>,
  ) => InvBox
  /** Events whose committed same-tag transition restarts all per-state effects (`invoke`, `run`, `after`). */
  readonly restart?: ReadonlyArray<E["_tag"]>
} & (
  | {
      readonly run?: never
      readonly catch?: never
    }
  | {
      /**
       * Multi-event ongoing activity (stream, WebSocket, observer, or child actor). Accepts a
       * function `(state, scope) => ...` or a `{ start, key?, when?, restart?, catch? }` config.
       */
      readonly run: StateRunInput<S, E, R, K>
      /** Turns an error thrown or rejected by function-form `run` into an event. */
      readonly catch?: (error: unknown) => E
    }
)

// Presence-based extraction: only keys whose inferred value is an `InvokeDef<...>` are kept,
// so `Promise<any>`, `Promise<unknown>`, and `Promise<never>` are all preserved accurately.
export type ExtractInvokes<Inv> = {
  readonly [
    K in keyof Inv & string as 0 extends 1 & Inv[K]
      ? never
      : [Inv[K]] extends [InvokeDef<infer _, infer _, infer _>]
        ? K
        : never
  ]: Inv[K] extends InvokeDef<infer A, infer _, infer _> ? A : never
}

export type ExtractInvokeMeta<Inv> = {
  readonly [
    K in keyof Inv & string as 0 extends 1 & Inv[K]
      ? never
      : [Inv[K]] extends [InvokeDef<infer _, infer _, infer _>]
        ? K
        : never
  ]: Inv[K] extends InvokeDef<infer A, infer S extends Tagged, infer Item>
    ? InvokeMeta<A, S, Item>
    : never
}

type MergeRecords<A, B> = {
  readonly [K in keyof A | keyof B]: K extends keyof A ? A[K] : K extends keyof B ? B[K] : never
}

export type ExtractAlwaysTags<S extends Tagged, Alw> = {
  readonly [K in keyof Alw & S["_tag"]]: 0 extends 1 & Alw[K]
    ? never
    : [Alw[K]] extends [undefined]
      ? never
      : Alw[K] extends (...args: ReadonlyArray<never>) => unknown
        ? K
        : never
}[keyof Alw & S["_tag"]]

export type Definition<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  R,
  G extends Graph<S>,
  F extends ScopedMap<E> = EmptyRecord,
  Inv extends { readonly [K in S["_tag"]]?: unknown } = EmptyRecord,
  A extends ScopedRunMap = EmptyRecord,
  SInv extends Record<string, unknown> = EmptyRecord,
  SAft extends ScopedAfterMap = EmptyRecord,
  Alw extends { readonly [K in S["_tag"]]?: unknown } = EmptyRecord,
> = {
  readonly initial: S
  /**
   * Shared event handlers scoped to `from` states (or `"*"`). A state's own `on` overrides scoped
   * handlers. Pass a single `{ from, handle }` or `(rule) => [rule(...), ...]` for ordered layers.
   */
  readonly on?: {
    readonly [T in keyof F & E["_tag"]]?:
      | {
          readonly from: F[T] & ScopedFrom<S>
          readonly handle: ScopedHandle<S, E, O, G, FromTags<S, NoInfer<F[T]>>, T>
        }
      | ((rule: ScopedOnRuleBuilder<S, E, O, G, T>) => ReadonlyArray<ScopedOnRuleDef>)
  }
  /**
   * Top-level named `invoke` tasks scoped across `from` states (or `"*"`), supporting single
   * concurrent tasks and dynamic `items` keyed fan-out tasks.
   */
  readonly invoke?: {
    readonly [Name in keyof SInv]: (
      task: ScopedInvokeBuilder<S, E, O, R, G>,
    ) => SInv[Name] extends InvokeDef<infer _, infer _, infer _>
      ? SInv[Name]
      : // oxlint-disable-next-line typescript/no-explicit-any
        InvokeDef<any, any, any>
  }
  /**
   * Top-level named ongoing activities scoped across `from` states (or `"*"`). Pass a plain
   * `{ from, start, key?, when?, restart?, catch? }` or `(each) => each({ from, items, key, start })`.
   */
  readonly run?: {
    readonly [Name in keyof A]:
      | {
          readonly from: A[Name] & ScopedFrom<S>
          readonly start: (
            state: Variant<S, FromTags<S, NoInfer<A[Name]>>>,
            scope: Scope<E, R>,
          ) => void | Promise<void>
          readonly when?: (state: Variant<S, FromTags<S, NoInfer<A[Name]>>>) => boolean
          readonly key?: (state: Variant<S, FromTags<S, NoInfer<A[Name]>>>) => unknown
          readonly restart?: ReadonlyArray<E["_tag"]>
          readonly catch?: (error: unknown) => E
        }
      | ((each: EachRunBuilder<S, E, R>) => EachRunDef)
  }
  /**
   * Top-level named timers scoped across `from` states (or `"*"`). Pass a plain
   * `{ from, ms | at, to, key?, when?, restart? }` or `(each) => each({ from, items, key, ms | at, to })`.
   */
  readonly after?: {
    readonly [Name in keyof SAft]:
      | ({
          readonly from: SAft[Name] & ScopedFrom<S>
          readonly to: ScopedAfterHandler<S, O, G, FromTags<S, NoInfer<SAft[Name]>>>
          readonly when?: (state: Variant<S, FromTags<S, NoInfer<SAft[Name]>>>) => boolean
          readonly key?: (state: Variant<S, FromTags<S, NoInfer<SAft[Name]>>>) => unknown
          readonly restart?: ReadonlyArray<E["_tag"]>
        } & AfterSchedule<Variant<S, FromTags<S, NoInfer<SAft[Name]>>>>)
      | ((each: EachAfterBuilder<S, E, O, G>) => EachAfterDef)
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
      K extends keyof Inv
        ? Inv[K] extends InvokeDef<any, any, any>
          ? Inv[K]
          : InvokeDef<any, any, any>
        : InvokeDef<any, any, any>
    >
  } & {
    readonly [K in keyof Inv]?: {
      readonly invoke?: (...args: ReadonlyArray<never>) => Inv[K]
    }
  } & {
    readonly [K in keyof Alw]?: {
      readonly always?: Alw[K]
    }
  }
}

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never

type ExpandAlways<
  S extends Tagged,
  G extends Graph<S>,
  Tags extends S["_tag"],
  Alw extends S["_tag"],
  Seen extends S["_tag"] = never,
> = [Alw] extends [never]
  ? Tags
  : Exclude<Tags & Alw, Seen> extends never
    ? Tags
    : ExpandAlways<
        S,
        G,
        Tags | G[Exclude<Tags & Alw, Seen>][number],
        Alw,
        Seen | Exclude<Tags & Alw, Seen>
      >

type NextState<
  S extends Tagged,
  G extends Graph<S>,
  Current extends S,
  Alw extends S["_tag"] = never,
> = Variant<S, ExpandAlways<S, G, Current["_tag"] | G[Current["_tag"]][number], Alw>>

type InvokeResult<Inv extends Record<string, unknown>, Current extends Tagged> = 0 extends 1 & Inv
  ? unknown
  : IsUnion<Current["_tag"]> extends true
    ? unknown
    : Current["_tag"] extends keyof Inv
      ? Inv[Current["_tag"]]
      : unknown

export type CombinedInvokes<
  Inv extends Record<string, unknown>,
  SInv extends Record<string, unknown>,
> = MergeRecords<ExtractInvokes<Inv>, ExtractInvokes<SInv>>

export type CombinedInvokeMeta<
  Inv extends Record<string, unknown>,
  SInv extends Record<string, unknown>,
> = MergeRecords<ExtractInvokeMeta<Inv>, ExtractInvokeMeta<SInv>>

export type Machine<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  G extends Graph<S> = Graph<S>,
  // Default `any` keeps `Machine<S, E, O, R>` assignable from concrete invoking machines
  // (contravariant `done` parameter) while concrete machines carry exact invoke maps.
  // oxlint-disable-next-line typescript/no-explicit-any
  Inv extends Record<string, unknown> = any,
  // oxlint-disable-next-line typescript/no-explicit-any
  Meta extends Record<string, InvokeMeta> = any,
  Alw extends S["_tag"] = S["_tag"],
> = {
  readonly initial: S
  readonly graph: G
  /**
   * Pure: applies `event` and settles any chained `always` transitions, collecting `emit` outputs
   * into `step.outputs`. Throws `IllegalTransition` on graph violation or `StepLimitExceeded` on
   * an `always` cycle.
   */
  readonly transition: <Current extends S>(
    state: Current,
    event: EventInput<E>,
  ) => Step<NextState<S, G, Current, Alw>, O>
  /**
   * Whether `event` would change `state`: false when ignored or refused. Runs no outputs.
   */
  readonly can: (state: S, event: EventInput<E>) => boolean
  /** Pure: applies the state's per-state `invoke.done` handler (and any chained `always`). */
  readonly done: <Current extends S>(
    state: Current,
    result: InvokeResult<Inv, Current>,
  ) => Step<NextState<S, G, Current, Alw>, O>
  /** Pure: applies the state's per-state `invoke.fail` handler (and any chained `always`). */
  readonly fail: <Current extends S>(
    state: Current,
    error: unknown,
  ) => Step<NextState<S, G, Current, Alw>, O>
  /**
   * Pure: applies the state's `after.to` handler (when `name` is omitted) or the named top-level
   * scoped `after` handler (when `name` is provided), plus any chained `always`.
   */
  readonly after: <Current extends S>(
    state: Current,
    name?: string,
  ) => Step<NextState<S, G, Current, Alw>, O>
  /** Pure: unified dispatcher for any `Trigger` (event, per-state/scoped/each invoke or after). */
  readonly step: (state: S, trigger: Trigger<E>) => Step<S, O>
  /**
   * Runs the state's per-state `run` activity and returns a Promise that settles when it finishes.
   * Errors become events through `catch`, or reject if uncaught and the signal has not aborted.
   */
  readonly run: (state: S, scope: Scope<E, R>) => Promise<void>
  readonly [machineInvokesBrand]?: () => Inv
  readonly [machineInvokeMetaBrand]?: () => Meta
  readonly [machineDepsBrand]?: () => R
}

/** Rejected on pending and future `actor.waitFor` promises when `actor.stop()` is called. */
export class ActorStopped extends Error {
  readonly _tag = "ActorStopped"
  override readonly name = "ActorStopped"

  constructor() {
    super("Actor was stopped")
  }
}

/** Thrown when `always` chains or synchronous actor drain steps exceed the cycle guard limit. */
export class StepLimitExceeded extends Error {
  readonly _tag = "StepLimitExceeded"
  override readonly name = "StepLimitExceeded"
  readonly limit: number
  readonly kind: "always" | "drain"

  constructor(limit: number, kind: "always" | "drain") {
    super(`Exceeded ${limit} synchronous ${kind} steps (possible cycle)`)
    this.limit = limit
    this.kind = kind
  }
}

export type Actor<S extends Tagged, E extends Tagged, O extends Tagged = Tagged> = {
  /** Pre-load initial state, used by SSR/hydration before client storage takes over. */
  readonly initial: S
  /** `true` once `stop()` has been called or the actor's `signal` aborted. */
  readonly stopped: boolean
  readonly get: () => S
  /**
   * Processes `event` synchronously and returns its `Step`, `{ _tag: "queued" }` when called
   * re-entrantly during an active step, or `{ _tag: "ignored" }` once stopped.
   */
  readonly send: (event: EventInput<E>) => SendResult<S, O>
  /** `machine.can` against the current state (or `at`, when checking a rendered snapshot). */
  readonly can: (event: EventInput<E>, at?: S) => boolean
  /**
   * Activates effects (`invoke`, `run`, `after`) without registering a listener. Ideal for
   * headless services, coordinators, and child actors. Returns a release function.
   */
  readonly start: () => () => void
  /** Svelte store contract: calls `listener` now, then on every change. */
  readonly subscribe: (listener: (state: S) => void) => () => void
  /**
   * Resolves with the first subsequent `StepRecord` for which `predicate` returns `true`.
   * Throwing inside `predicate` rejects the promise without aborting the step. Rejects with
   * `ActorStopped` if stopped (or already stopped), or with `options.signal.reason` if aborted.
   */
  readonly waitFor: {
    <R extends StepRecord<S, E, O>>(
      predicate: (record: StepRecord<S, E, O>) => record is R,
      options?: { readonly signal?: AbortSignal },
    ): Promise<R>
    (
      predicate: (record: StepRecord<S, E, O>) => boolean,
      options?: { readonly signal?: AbortSignal },
    ): Promise<StepRecord<S, E, O>>
  }
  /**
   * Permanently stops the actor: aborts all running activities (including `detached` states),
   * clears timers, listeners, and queued follow-ups, and rejects pending and future `waitFor`
   * promises with `ActorStopped`.
   */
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
  /** Activate effects immediately without waiting for a subscriber (headless / service mode). */
  readonly start?: boolean
  /** Automatically stops this actor when `signal` aborts (child supervision / request scope). */
  readonly signal?: AbortSignal
  /** Injectable clock for `after` (`ms` and `at`) timers. Defaults to global `Date.now`/`setTimeout`. */
  readonly clock?: Clock
  /** Runs for every step, including `ignored` and `refused`, for logging or devtools. */
  readonly onStep?: (record: StepRecord<S, E, O>) => void
  /** Receives async errors from listeners, outputs, or post-abort cleanups instead of microtask throws. */
  readonly onError?: (error: unknown) => void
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
