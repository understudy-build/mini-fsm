import type { Tagged, Variant } from "./match.ts"

/** Tags whose union member requires no properties other than `_tag`. */
export type BareTag<U extends Tagged> = {
  readonly [K in U["_tag"]]: { readonly _tag: K } extends Variant<U, K> ? K : never
}[U["_tag"]]

/** Event tags whose union member requires no properties other than `_tag`. */
export type BareEventTag<E extends Tagged> = BareTag<E>

/** Either a full event object `E`, or a bare tag string for payloadless events. */
export type EventInput<E extends Tagged> = E | (string & BareTag<E>)

/** Either a full state object `S`, or a bare tag string for payloadless states. */
export type StateInput<S extends Tagged> = S | (string & BareTag<S>)

/** Either a full output object `O`, or a bare tag string for payloadless outputs. */
export type OutputInput<O extends Tagged> = O | (string & BareTag<O>)

/** Initial state value (or bare tag) or lazy initializer evaluated once when no saved state loads. */
export type InitialInput<S extends Tagged> = StateInput<S> | (() => StateInput<S>)

/** Non-callable object constraint for `MachineSpec["deps"]`, keeping `DepsInput<R>` unambiguous. */
type DepsObject = object & {
  readonly call?: never
  readonly apply?: never
  readonly bind?: never
}

/** Named type parameters for `machine<Spec>()`: `state` and `event` are required. */
export type MachineSpec = {
  readonly state: Tagged
  readonly event: Tagged
  /** Events accepted by the machine and its work, hidden from actor and UI inputs. */
  readonly internal?: Tagged
  readonly output?: Tagged
  readonly deps?: DepsObject
}

export type SpecEvents<Spec extends MachineSpec> =
  | Spec["event"]
  | ("internal" extends keyof Spec ? Extract<Spec["internal"], Tagged> : never)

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
  : M extends { readonly send: (event: infer E) => void }
    ? Extract<E, Tagged>
    : never

/** Extracts the `Output` union from a `Machine` or `Actor` (`never` when it emits no outputs). */
export type OutputOf<M> = M extends {
  readonly transition: (state: never, event: never) => Step<Tagged, infer O extends Tagged>
}
  ? O
  : M extends {
        readonly waitForStep: (
          ...args: ReadonlyArray<never>
        ) => Promise<StepRecord<Tagged, Tagged, infer O extends Tagged>>
      }
    ? O
    : never

declare const invokeResultBrand: unique symbol
declare const machineInvokesBrand: unique symbol
declare const publicEvents: unique symbol
declare const machineDepsBrand: unique symbol

/** Extracts the `Deps` type from a `Machine` (`never` when the machine declares no deps). */
export type DepsOf<M> = M extends { readonly [machineDepsBrand]?: () => infer R } ? R : never

// oxlint-disable-next-line typescript/no-generated-empty-object-type
export type EmptyRecord = Record<never, never>

/** Extracts the map of `{ [stateTag]: InvokeResult }` from a `Machine`. */
export type InvokesOf<M> = M extends { readonly [machineInvokesBrand]?: () => infer Inv }
  ? 0 extends 1 & Inv
    ? EmptyRecord
    : Inv extends Record<string, unknown>
      ? Inv
      : EmptyRecord
  : EmptyRecord

/** What a state's `invoke.run` gets. `signal` aborts when leaving the state or on idle teardown. */
export type InvokeScope<R = never> = [R] extends [never]
  ? { readonly signal: AbortSignal }
  : { readonly deps: R; readonly signal: AbortSignal }

/** What an ongoing `effect` gets. `signal` aborts when the machine leaves the state or scope. */
export type Scope<E extends Tagged, R = never> = [R] extends [never]
  ? { readonly send: (event: EventInput<E>) => void; readonly signal: AbortSignal }
  : {
      readonly deps: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    }

/** Single target tag or list of target tags a state `K` may move to. */
export type ToInput<S extends Tagged, K extends S["_tag"]> =
  | Exclude<S["_tag"], K>
  | ReadonlyArray<Exclude<S["_tag"], K>>

/** Per-state raw `to` map inferred by `machine()`. States that omit `to` default to `unknown` (final). */
export type GraphInput<S extends Tagged> = {
  readonly [K in S["_tag"]]: unknown
}

/** Scheduler used by both state timers and keyed deadlines. Callbacks run after schedule returns. */
export type Clock = {
  readonly now: () => number
  readonly schedule: (ms: number, fire: () => void) => () => void
}

export type WorkKey = string | number
export type Cleanup = () => void | Promise<void>
export type Start<E extends Tagged, R> = (
  scope: Scope<E, R> & { readonly clock: Clock },
) => void | Cleanup | Promise<void | Cleanup>

export type Alarm<E extends Tagged> = { readonly event: EventInput<E> } & (
  | { readonly ms: number; readonly at?: never }
  | { readonly at: number; readonly ms?: never }
)

/** Describe live resources from a snapshot. Equal keys keep their original closure and signal. */
export type Work<E extends Tagged, R = never> = {
  readonly run: (key: WorkKey, start: Start<E, R>) => undefined
  /** One request per key. Map its outcome into an event only while this attempt is live. */
  readonly task: <A>(
    key: WorkKey,
    request: {
      readonly run: (scope: InvokeScope<R>) => Promise<A>
      readonly done: (value: NoInfer<A>) => EventInput<E>
      readonly fail: (error: unknown) => EventInput<E>
    },
  ) => undefined
  /** One-shot. A new delay or absolute deadline replaces the previous timer. */
  readonly after: (key: WorkKey, timer: Alarm<E>) => undefined
}

/** For each state tag, the other states it may move to. Staying in the same tag is always allowed. */
export type Graph<S extends Tagged> = {
  readonly [K in S["_tag"]]: ReadonlyArray<Exclude<S["_tag"], K>>
}

type ToTags<To> = [To] extends [never]
  ? never
  : To extends ReadonlyArray<infer T extends string>
    ? T
    : To extends string
      ? To
      : never

type NormalizeTo<S extends Tagged, K extends S["_tag"], To> = [To] extends [never]
  ? readonly []
  : To extends ReadonlyArray<Exclude<S["_tag"], K>>
    ? To
    : To extends Exclude<S["_tag"], K>
      ? readonly [To]
      : readonly []

export type NormalizeGraph<S extends Tagged, G extends GraphInput<S>> = {
  readonly [K in S["_tag"]]: NormalizeTo<S, K, G[K]>
}

/** Event filter for resetting a timer or restarting an activity on accepted same-tag events. */
export type ResetOn<E extends Tagged> = "*" | E["_tag"] | ReadonlyArray<E["_tag"]>

/** A handler's third argument when the machine declares an `output` type `O`. */
export type Emit<O extends Tagged> = {
  /**
   * Queues `output` as a one-shot output of this transition, such as a toast, analytics event,
   * focus move, or outbox message. Pure transition methods collect it into `step.outputs` and run
   * none of it; the actor passes it to `onOutput` once per step, after listeners see the new state
   * and before the next state's activity or timer starts. A guard that refuses still emits its
   * outputs.
   *
   * Outputs never run on restore, on subscribe, in `verify` or in `can`, and a step that throws
   * `IllegalTransition` drops them. Call `emit` while the handler runs: a later call throws.
   */
  (output: OutputInput<O>): void
}

/**
 * What one transition did. `ignored`: the state has no handler for it. `refused`: a handler
 * returned `undefined`. `stayed`: the machine kept its tag and its running activity/timer.
 * `entered`: the machine entered a state (or restarted its activity/timer via `resetOn`, `key`,
 * or `done`/`fail`/`after` re-entry).
 */
export type Step<S extends Tagged, O = never> =
  | { readonly _tag: "ignored" }
  | { readonly _tag: "refused"; readonly outputs: ReadonlyArray<O> }
  | { readonly _tag: "stayed"; readonly state: S; readonly outputs: ReadonlyArray<O> }
  | { readonly _tag: "entered"; readonly state: S; readonly outputs: ReadonlyArray<O> }

/** What caused a step observed by `onStep` and `waitForStep`. */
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

/** Runtime context supplied as the second argument to `onOutput` handlers. */
export type OutputMeta = {
  /** `true` while at least one subscriber is attached when this output dispatches. */
  readonly subscribed: boolean
}

/** Handles emitted outputs either with one function or an exhaustive map keyed by `_tag`. */
export type OutputHandler<O extends Tagged> =
  | ((output: O, meta: OutputMeta) => void)
  | { readonly [K in O["_tag"]]: (output: Variant<O, K>, meta: OutputMeta) => void }

type AllowedReturn<S extends Tagged, Allowed extends S["_tag"]> =
  | Variant<S, Allowed>
  | (BareTag<S> & Allowed)
  | undefined

type StateHandler<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  Allowed extends S["_tag"],
  T extends E["_tag"],
> =
  | (BareTag<S> & Allowed)
  | ([O] extends [never]
      ? (state: Variant<S, K>, event: Variant<E, T>) => AllowedReturn<S, Allowed>
      : (state: Variant<S, K>, event: Variant<E, T>, emit: Emit<O>) => AllowedReturn<S, Allowed>)

type AfterHandler<
  S extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  Allowed extends S["_tag"],
> =
  | (BareTag<S> & Allowed)
  | ([O] extends [never]
      ? (state: Variant<S, K>) => AllowedReturn<S, Allowed>
      : (state: Variant<S, K>, emit: Emit<O>) => AllowedReturn<S, Allowed>)

export type AfterConfig<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  K extends S["_tag"],
  Allowed extends S["_tag"],
> = {
  /** Delay in milliseconds, static (`undefined` / `Infinity` skips) or derived from the entered state. */
  readonly ms: number | undefined | ((state: Variant<S, K>) => number | undefined)
  /** Transition (or bare target tag) to run when the timer fires. */
  readonly to: AfterHandler<S, O, K, Allowed>
  /** When `key` changes on a same-tag update, the timer resets. */
  readonly key?: (state: Variant<S, K>) => unknown
  /** Events whose accepted same-tag step resets the timer (`"*"` for any same-tag event). */
  readonly resetOn?: ResetOn<E>
}

type InvokeDone<
  S extends Tagged,
  K extends S["_tag"],
  Allowed extends S["_tag"],
  O extends Tagged,
  A,
> =
  | (BareTag<S> & Allowed)
  | ([O] extends [never]
      ? (state: Variant<S, K>, result: NoInfer<A>) => AllowedReturn<S, Allowed>
      : (state: Variant<S, K>, result: NoInfer<A>, emit: Emit<O>) => AllowedReturn<S, Allowed>)

type InvokeFail<
  S extends Tagged,
  K extends S["_tag"],
  Allowed extends S["_tag"],
  O extends Tagged,
> =
  | (BareTag<S> & Allowed)
  | ([O] extends [never]
      ? (state: Variant<S, K>, error: unknown) => AllowedReturn<S, Allowed>
      : (state: Variant<S, K>, error: unknown, emit: Emit<O>) => AllowedReturn<S, Allowed>)

export type InvokeConfig<
  S extends Tagged,
  K extends S["_tag"],
  Allowed extends S["_tag"],
  E extends Tagged,
  O extends Tagged,
  R,
  A,
> = {
  readonly run: (state: Variant<S, K>, scope: InvokeScope<R>) => Promise<A>
  readonly done: InvokeDone<S, K, Allowed, O, A>
  readonly fail: InvokeFail<S, K, Allowed, O>
  /** When `key` changes on a same-tag `on` update, the in-flight invoke aborts and restarts. */
  readonly key?: (state: Variant<S, K>) => unknown
  /** Events whose accepted same-tag step aborts and restarts the in-flight invoke (`"*"` for any). */
  readonly resetOn?: ResetOn<E>
}

export type InvokeDef<A> = {
  readonly [invokeResultBrand]: () => A
}

export type InvokeBuilder<
  S extends Tagged,
  K extends S["_tag"],
  Allowed extends S["_tag"],
  E extends Tagged,
  O extends Tagged,
  R,
> = <A>(config: InvokeConfig<S, K, Allowed, E, O, R, A>) => InvokeDef<A>

export type EffectFn<S extends Tagged, E extends Tagged, R = never> = (
  state: S,
  scope: Scope<E, R>,
) => void | Promise<void>

export type EffectConfig<S extends Tagged, E extends Tagged, R = never> = {
  readonly start: EffectFn<S, E, R>
  /** Turns an error thrown or rejected by `start` into an event. Without it, the error is unhandled. */
  readonly catch?: (error: unknown) => EventInput<E>
  /** When `key` changes on a same-tag update, the running effect aborts and restarts. */
  readonly key?: (state: S) => unknown
  /** Events whose accepted same-tag step aborts and restarts the effect (`"*"` for any). */
  readonly resetOn?: ResetOn<E>
}

export type EffectDef<S extends Tagged, E extends Tagged, R = never> =
  | EffectFn<S, E, R>
  | EffectConfig<S, E, R>

/** Tags allowed as targets by every state in `From` (De Morgan intersection of `K | G[K]`). */
type CommonTargets<S extends Tagged, G extends Graph<S>, From extends S["_tag"]> = Exclude<
  S["_tag"],
  { readonly [K in From]: Exclude<S["_tag"], K | G[K][number]> }[From]
>

/**
 * Handler shared across `From` states. Return a target allowed by every state in `From`, or
 * `undefined` to refuse the event without weakening graph checks.
 */
type ScopedHandle<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  G extends Graph<S>,
  From extends S["_tag"],
  T extends E["_tag"],
> =
  | (BareTag<S> & NoInfer<CommonTargets<S, G, From>>)
  | ([O] extends [never]
      ? (
          state: Variant<S, From>,
          event: Variant<E, T>,
        ) => AllowedReturn<S, NoInfer<CommonTargets<S, G, From>>>
      : (
          state: Variant<S, From>,
          event: Variant<E, T>,
          emit: Emit<O>,
        ) => AllowedReturn<S, NoInfer<CommonTargets<S, G, From>>>)

export type ScopedFrom<S extends Tagged> = "*" | ReadonlyArray<S["_tag"]>

export type ScopedMap<S extends Tagged, E extends Tagged> = {
  readonly [T in E["_tag"]]?: ScopedFrom<S>
}

export type ScopedEffectMap<S extends Tagged> = Readonly<Record<string, ScopedFrom<S>>>

type Node<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  R,
  K extends S["_tag"],
  To,
  InvBox,
> = {
  /** The other states this one may move to. Omit or pass `[]` for a final state. */
  readonly to?: To & ToInput<S, K>
  /** Keep active work alive without subscribers until the machine leaves detached states. */
  readonly detached?: boolean
  /**
   * Each handler takes the current state and the event and returns the next state (or bare tag),
   * or `undefined` to refuse. Payloadless targets can be written directly as a bare tag string.
   * Keep handlers pure, because `verify` and `can` call them too; queue one-shot effects through
   * `emit` when the machine declares an `output` type.
   */
  readonly on?: {
    readonly [T in E["_tag"]]?: StateHandler<S, E, O, K, K | ToTags<NoInfer<To>>, T>
  }
  /** Optional declarative timer scoped to being in this state. Can coexist with `invoke` or `effect`. */
  readonly after?: AfterConfig<S, E, O, K, K | ToTags<NoInfer<To>>>
} & (
  | {
      readonly invoke?: never
      readonly effect?: never
    }
  | {
      /**
       * Single-shot async work scoped to this state. Settling runs `done` or `fail` through the
       * state that started it, dropping late settlements once the state is exited. Mutually
       * exclusive with per-state `effect`.
       */
      readonly invoke: (task: InvokeBuilder<S, K, K | ToTags<NoInfer<To>>, E, O, R>) => InvBox
      readonly effect?: never
    }
  | {
      readonly invoke?: never
      /**
       * Multi-event ongoing activity (such as a stream, upload progress, WebSocket, or observer).
       * Runs on enter/restore once subscribed, aborts `signal` on exit or idle teardown, and
       * reports events via `send`. Mutually exclusive with per-state `invoke`.
       */
      readonly effect: EffectDef<Variant<S, K>, E, R>
    }
)

// Presence-based extraction: only keys whose inferred value is an `InvokeDef<A>` are kept,
// so `Promise<any>`, `Promise<unknown>`, `Promise<void>`, and `Promise<never>` are all preserved accurately.
export type ExtractInvokes<S extends Tagged, Inv> = {
  readonly [
    K in keyof Inv & S["_tag"] as 0 extends 1 & Inv[K]
      ? never
      : [Inv[K]] extends [InvokeDef<infer _>]
        ? K
        : never
  ]: Inv[K] extends InvokeDef<infer A> ? A : never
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
  G extends GraphInput<S>,
  F extends ScopedMap<S, E>,
  Inv extends { readonly [K in S["_tag"]]?: unknown },
  A extends ScopedEffectMap<S> = EmptyRecord,
> = {
  readonly initial: StateInput<S>
  /** Pure projection of the work this snapshot owns, across any number of states. */
  readonly work?: (state: S, work: Work<E, R>) => undefined
  /**
   * Shared handlers scoped to an explicit `from` list of state tags (or `"*"` for all states).
   * A state's own `on` overrides a scoped handler for the same event. Return `undefined` to refuse.
   */
  readonly on?: {
    readonly [T in keyof F & E["_tag"]]?: {
      readonly from: F[T]
      readonly handle: ScopedHandle<S, E, O, NormalizeGraph<S, G>, FromTags<S, F[T]>, T>
    }
  }
  /**
   * Ongoing effects scoped to a subset of states (or `"*"` for all states). Start when entering
   * `from` while subscribed, stay alive across transitions within `from` (unless `key` changes),
   * and abort when leaving `from`, on idle teardown, or on `actor.stop()`. Coexists with
   * per-state `invoke` and `effect`.
   */
  readonly effect?: {
    readonly [Name in keyof A]: {
      readonly from: A[Name]
      readonly start: EffectFn<Variant<S, FromTags<S, NoInfer<A[Name]>>>, E, R>
      readonly catch?: (error: unknown) => EventInput<E>
      /** When `key` changes across transitions inside `from`, the scoped effect aborts and restarts. */
      readonly key?: (state: Variant<S, FromTags<S, NoInfer<A[Name]>>>) => unknown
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
      K extends keyof Inv
        ? Inv[K] extends InvokeDef<any>
          ? Inv[K]
          : InvokeDef<any>
        : InvokeDef<any>
    >
  } & {
    readonly [K in keyof Inv & S["_tag"]]?: {
      readonly invoke?: (...args: ReadonlyArray<never>) => Inv[K]
    }
  }
}

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never

type NextState<S extends Tagged, G extends Graph<S>, Current extends S> = Variant<
  S,
  Current["_tag"] | G[Current["_tag"]][number]
>

type InvokeResult<Inv extends Record<string, unknown>, Current extends Tagged> = 0 extends 1 & Inv
  ? unknown
  : IsUnion<Current["_tag"]> extends true
    ? unknown
    : Current["_tag"] extends keyof Inv
      ? Inv[Current["_tag"]]
      : unknown

export type Machine<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  G extends Graph<S> = Graph<S>,
  // Default `any` keeps `Machine<S, E, O, R>` assignable from concrete invoking machines
  // (contravariant `done` parameter) while concrete machines carry exact `ExtractInvokes`.
  // oxlint-disable-next-line typescript/no-explicit-any
  Inv extends Record<string, unknown> = any,
  Public extends E = NoInfer<E>,
> = {
  readonly [publicEvents]?: () => Public
  readonly initial: S
  readonly graph: G
  /** Collect keyed alarms without starting any work or reading a clock. */
  readonly alarms: (state: S) => ReadonlyMap<WorkKey, Alarm<E>>
  /**
   * Pure: collects what handlers queue with `emit` into `step.outputs` and runs none of it.
   * Throws `IllegalTransition` when a handler returns a state its `to` does not list.
   */
  readonly transition: <Current extends S>(
    state: Current,
    event: EventInput<E>,
  ) => Step<NextState<S, G, Current>, O>
  /**
   * Whether `event` would change `state`: false when the state has no handler for it or a guard
   * returns `undefined`. Use it to disable the control that sends the event. Runs no outputs.
   */
  readonly can: (state: S, event: EventInput<E>) => boolean
  /** Pure: applies the state's `invoke.done` handler without running effects. */
  readonly done: <Current extends S>(
    state: Current,
    result: InvokeResult<Inv, Current>,
  ) => Step<NextState<S, G, Current>, O>
  /** Pure: applies the state's `invoke.fail` handler without running effects. */
  readonly fail: <Current extends S>(
    state: Current,
    error: unknown,
  ) => Step<NextState<S, G, Current>, O>
  /** Pure: applies the state's `after.to` handler without running effects. */
  readonly after: <Current extends S>(state: Current) => Step<NextState<S, G, Current>, O>
  /**
   * Runs the state's `effect` activity and returns a Promise that settles when it finishes. Errors
   * become events through `catch`, or reject if uncaught and the signal has not aborted.
   */
  readonly effect: (state: S, scope: Scope<E, R>) => Promise<void>
  readonly [machineInvokesBrand]?: () => Inv
  readonly [machineDepsBrand]?: () => R
}

/** Machine input for actors and UI bindings. Retains the public event union. */
// oxlint-disable-next-line typescript/no-explicit-any
export type ActorMachine<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged,
  R,
  Public extends E,
> = Machine<S, E, O, R, Graph<S>, any, Public>

/** A synchronous chain of sends failed to stabilize within the actor's budget. */
export class StepLimit extends Error {
  readonly _tag = "StepLimit"
  override readonly name = "StepLimit"
  readonly limit: number
  readonly state: string
  readonly trigger: string

  constructor(limit: number, { state, trigger }: { state: string; trigger: string }) {
    super(`Actor exceeded ${limit} synchronous steps in "${state}" before "${trigger}"`)
    this.limit = limit
    this.state = state
    this.trigger = trigger
  }
}

/** Rejected by waitFor and waitForStep when the actor stops. */
export class ActorStopped extends Error {
  readonly _tag = "ActorStopped"
  override readonly name = "ActorStopped"

  constructor() {
    super("Actor was stopped")
  }
}

export type Actor<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = Tagged,
  Public extends E = E,
> = {
  /** Pre-load initial state, used by SSR/hydration before client storage takes over. */
  readonly initial: S
  readonly get: () => S
  /** Keep the actor active independently of subscriptions, until stop(). Idempotent. */
  readonly start: () => Actor<S, E, O, Public>
  readonly send: (event: EventInput<Public>) => void
  /** `machine.can` against the current state (or `at`, when checking a rendered snapshot). */
  readonly can: (event: EventInput<Public>, at?: S) => boolean
  /** Calls the listener now and on every change. After stop, delivers only the final snapshot. */
  readonly subscribe: (listener: (state: S) => void) => () => void
  /**
   * Resolves with the first state matching a tag, list of tags, or predicate. Checks `actor.get()`
   * immediately first (unless `options.signal` is already aborted). Rejects with `ActorStopped` if
   * `stop()` is called, or with `options.signal.reason` if `signal` aborts.
   */
  readonly waitFor: {
    <const K extends S["_tag"]>(
      tag: K,
      options?: { readonly signal?: AbortSignal },
    ): Promise<Variant<S, K>>
    <const K extends S["_tag"]>(
      tags: readonly [K, ...ReadonlyArray<K>],
      options?: { readonly signal?: AbortSignal },
    ): Promise<Variant<S, K>>
    <R extends S>(
      predicate: (state: S) => state is R,
      options?: { readonly signal?: AbortSignal },
    ): Promise<R>
    (predicate: (state: S) => boolean, options?: { readonly signal?: AbortSignal }): Promise<S>
  }
  /**
   * Resolves with the first subsequent `StepRecord` for which `predicate` returns `true`.
   * Throwing inside `predicate` rejects the promise without aborting the step. Rejects with
   * `ActorStopped` if `stop()` is called, or with `options.signal.reason` if `signal` aborts.
   */
  readonly waitForStep: {
    <R extends StepRecord<S, E, O>>(
      predicate: (record: StepRecord<S, E, O>) => record is R,
      options?: { readonly signal?: AbortSignal },
    ): Promise<R>
    (
      predicate: (record: StepRecord<S, E, O>) => boolean,
      options?: { readonly signal?: AbortSignal },
    ): Promise<StepRecord<S, E, O>>
  }
  readonly stopped: boolean
  /** Permanently cancel work, drop queued inputs and observers, and reject pending and future waits. */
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

export type ActorSettings<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
> = {
  /** Starting state (or bare tag) or lazy initializer (also the fallback when `slot` is empty or discards saved data). */
  readonly initial?: InitialInput<S>
  /** Clock for all timers. Defaults to Date.now and setTimeout. */
  readonly clock?: Clock
  /** Maximum synchronous steps in one drain. Defaults to 10,000. */
  readonly maxSteps?: number
  /** Reports uncaught background errors. Defaults to throwing on a microtask. */
  readonly onError?: (error: unknown) => void
  /** Persistence slot loaded once at creation and saved on each committing step. */
  readonly slot?: Slot<S>
  /** Runs for every step, including `ignored` and `refused`, for logging or devtools. */
  readonly onStep?: (record: StepRecord<S, E, O>) => void
  readonly deps?: DepsInput<R>
  readonly onOutput?: OutputHandler<O>
}

export type ActorOptions<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
> = ActorSettings<S, E, O, R> &
  ([O] extends [never]
    ? { readonly onOutput?: never }
    : {
        /** Runs each one-shot output emitted by a handler, once per step, in queue order. */
        readonly onOutput: OutputHandler<O>
      }) &
  ([R] extends [never]
    ? { readonly deps?: never }
    : {
        /** Runtime dependencies passed to `invoke.run` and `effect`. Accepts an object or getter. */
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
