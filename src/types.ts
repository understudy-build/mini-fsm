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
  : M extends { readonly send: (event: infer E) => void }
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
   * and before the next state's activity or timer starts. A guard that refuses still emits its
   * outputs.
   *
   * Outputs never run on restore, on subscribe, in `verify` or in `can`, and a step that throws
   * `IllegalTransition` drops them. Call `emit` while the handler runs: a later call throws.
   */
  (output: O): void
}

/**
 * What one transition did. `ignored`: the state has no handler for it. `refused`: a guard returned
 * `state` (or `undefined` in a scoped `on` handler). `stayed`: the machine kept its tag and its
 * running activity/timer. `entered`: the machine entered a state (or restarted its activity/timer
 * via `restart`, `key`, or `done`/`fail`/`after` re-entry).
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

/** Runtime context supplied as the second argument to `onOutput` handlers. */
export type OutputMeta = {
  /** `true` while at least one subscriber is attached when this output dispatches. */
  readonly subscribed: boolean
}

/** Handles emitted outputs either with one function or an exhaustive map keyed by `_tag`. */
export type OutputHandler<O extends Tagged> =
  | ((output: O, meta: OutputMeta) => void)
  | { readonly [K in O["_tag"]]: (output: Variant<O, K>, meta: OutputMeta) => void }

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
  /** Delay in milliseconds, static (`undefined` / `Infinity` skips) or derived from the entered state. */
  readonly ms: number | undefined | ((state: Variant<S, K>) => number | undefined)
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
> = [O] extends [never]
  ? (
      state: Variant<S, From>,
      event: Variant<E, T>,
    ) => Variant<S, NoInfer<CommonTargets<S, G, From>>> | undefined
  : (
      state: Variant<S, From>,
      event: Variant<E, T>,
      emit: Emit<O>,
    ) => Variant<S, NoInfer<CommonTargets<S, G, From>>> | undefined

export type ScopedFrom<S extends Tagged> = "*" | ReadonlyArray<S["_tag"]>

export type ScopedMap<S extends Tagged, E extends Tagged> = {
  readonly [T in E["_tag"]]?: ScopedFrom<S>
}

export type ScopedRunMap<S extends Tagged> = Readonly<Record<string, ScopedFrom<S>>>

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
      ) => InvBox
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
      /** Events whose same-tag result restarts `run` and any `after` timer. */
      readonly restart?: ReadonlyArray<E["_tag"]>
    }
)

// Presence-based extraction: only keys whose inferred value is an `InvokeDef<A>` are kept,
// so `Promise<any>`, `Promise<unknown>`, and `Promise<never>` are all preserved accurately.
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
  G extends Graph<S>,
  F extends ScopedMap<S, E>,
  Inv extends { readonly [K in S["_tag"]]?: unknown },
  A extends ScopedRunMap<S> = EmptyRecord,
> = {
  readonly initial: S
  /**
   * Shared handlers scoped to an explicit `from` list of state tags (or `"*"` for all states).
   * A state's own `on` overrides a scoped handler for the same event. Return `undefined` to refuse.
   */
  readonly on?: {
    readonly [T in keyof F & E["_tag"]]?: {
      readonly from: F[T]
      readonly handle: ScopedHandle<S, E, O, G, FromTags<S, F[T]>, T>
    }
  }
  /**
   * Ongoing activities scoped to a subset of states (or `"*"` for all states). Start when entering
   * `from` while subscribed, stay alive across transitions within `from`, and abort when leaving
   * `from`, on last unsubscribe, or on `actor.stop()`. Coexists with per-state `invoke` and `run`.
   */
  readonly run?: {
    readonly [Name in keyof A]: {
      readonly from: A[Name]
      readonly start: (
        state: Variant<S, FromTags<S, NoInfer<A[Name]>>>,
        scope: Scope<E, R>,
      ) => void | Promise<void>
      readonly catch?: (error: unknown) => E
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
    readonly [K in keyof Inv]?: {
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
  ) => Step<NextState<S, G, Current>, O>
  /**
   * Whether `event` would change `state`: false when the state has no handler for it or a guard
   * returns `state` (or `undefined`). Use it to disable the control that sends the event. Runs no outputs.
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
   * Runs the state's `run` activity and returns a Promise that settles when it finishes. Errors
   * become events through `catch`, or reject if uncaught and the signal has not aborted.
   */
  readonly run: (state: S, scope: Scope<E, R>) => Promise<void>
  readonly [machineInvokesBrand]?: () => Inv
  readonly [machineDepsBrand]?: () => R
}

/** Rejected on pending `actor.waitFor` promises when `actor.stop()` is called. */
export class ActorStopped extends Error {
  readonly _tag = "ActorStopped"
  override readonly name = "ActorStopped"

  constructor() {
    super("Actor was stopped")
  }
}

export type Actor<S extends Tagged, E extends Tagged, O extends Tagged = Tagged> = {
  /** Pre-load initial state, used by SSR/hydration before client storage takes over. */
  readonly initial: S
  readonly get: () => S
  readonly send: (event: EventInput<E>) => void
  /** `machine.can` against the current state (or `at`, when checking a rendered snapshot). */
  readonly can: (event: EventInput<E>, at?: S) => boolean
  /** Svelte store contract: calls `listener` now, then on every change. */
  readonly subscribe: (listener: (state: S) => void) => () => void
  /**
   * Resolves with the first subsequent `StepRecord` for which `predicate` returns `true`.
   * Throwing inside `predicate` rejects the promise without aborting the step. Rejects with
   * `ActorStopped` if `stop()` is called, or with `options.signal.reason` if `signal` aborts.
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
   * Aborts all running activities (including `abortOnUnsubscribe: false` invokes) and timers,
   * drops queued follow-up steps and listeners, and rejects pending `waitFor` promises.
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
