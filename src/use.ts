import { configure, type Features } from "./activities.ts"
import { after as timer } from "./after.ts"
import { effect as stream } from "./effect.ts"
import { invoke as request } from "./invoke.ts"
import type { Tagged, Variant } from "./match.ts"
import { work as keyed } from "./reconcile.ts"
import type {
  AfterConfig,
  AllowedReturn,
  EffectDef,
  EffectFn,
  EventInput,
  FromTags,
  InvokeConfig,
  InvokeDef,
  MachineSpec,
  ScopedEffectMap,
  SpecDeps,
  SpecEvents,
  SpecOutput,
  Work,
} from "./types.ts"

type Tag<S extends MachineSpec> = S["state"]["_tag"]
type Destination<S extends MachineSpec> = AllowedReturn<S["state"], Tag<S>>
type Target<T> = T extends Tagged ? T["_tag"] : T extends string ? T : never

// The definition infers Spec and K into each call. Only actual destinations and
// request results flow back out, so a helper can't widen the graph to fit itself.
declare const activity: unique symbol
export type Activity<Kind, in out Spec, K = never, To = never, Result = never> = {
  readonly [activity]: { kind: Kind; spec: Spec; tag: K; to: To; result: Result }
}

type Pair<A, B> = A | B | readonly [A, B] | readonly [B, A]
export type StateUse<S, K, To, Result> = Pair<
  Activity<"after", S, K, To>,
  Activity<"invoke", S, K, To, Result> | Activity<"effect", S, K>
>
export type MachineUse<S> = Pair<Activity<"work", S>, Activity<"effects", S>>

type Implementations = Required<Features> & { effects: typeof stream }

const define = <Kind extends keyof Implementations, S, K, To, Result>(
  kind: Kind,
  options: { feature: Implementations[Kind]; config: unknown },
): Activity<Kind, S, K, To, Result> => {
  // Hide the runtime implementation behind the typed declaration.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { kind, configure, ...options } as unknown as Activity<Kind, S, K, To, Result>
}

type Timeout<S extends MachineSpec, K extends Tag<S>, T extends Destination<S>> = AfterConfig<
  S["state"],
  SpecEvents<S>,
  SpecOutput<S>,
  K,
  Tag<S>,
  T
>

/** Schedule a state transition. Leave the state to cancel it. */
export function after<S extends MachineSpec, K extends Tag<S>, const T extends Destination<S>>(
  ms: Timeout<S, K, T>["ms"],
  to: Timeout<S, K, T>["to"],
): Activity<"after", S, K, NoInfer<Target<T>>>
/** Set a timer with a restart key or an event filter. */
export function after<S extends MachineSpec, K extends Tag<S>, const T extends Destination<S>>(
  config: Timeout<S, K, T>,
): Activity<"after", S, K, NoInfer<Target<T>>>
export function after(ms: unknown, to?: unknown): unknown {
  return define("after", { feature: timer, config: typeof ms === "object" ? ms : { ms, to } })
}

/** Start one request on entry. Only the current request can settle. */
export const invoke = <
  S extends MachineSpec,
  K extends Tag<S>,
  A,
  const D extends Destination<S>,
  const F extends Destination<S>,
>(
  config: InvokeConfig<S["state"], K, Tag<S>, SpecEvents<S>, SpecOutput<S>, SpecDeps<S>, A, D, F>,
): Activity<"invoke", S, K, NoInfer<Target<D> | Target<F>>, InvokeDef<A>> =>
  define("invoke", { feature: request, config })

/** Start a stream while this state is active. */
export const effect = <S extends MachineSpec, K extends Tag<S>>(
  config: EffectDef<Variant<S["state"], K>, SpecEvents<S>, SpecDeps<S>>,
): Activity<"effect", S, K> => define("effect", { feature: stream, config })

/** Keep named streams alive across transitions within their `from` sets. */
export const effects = <
  S extends MachineSpec,
  const A extends ScopedEffectMap<S["state"]>,
>(config: {
  readonly [Name in keyof A]: {
    readonly from: A[Name]
    readonly start: EffectFn<
      Variant<S["state"], FromTags<S["state"], NoInfer<A[Name]>>>,
      SpecEvents<S>,
      SpecDeps<S>
    >
    readonly catch?: (error: unknown) => EventInput<SpecEvents<S>>
    readonly key?: (state: Variant<S["state"], FromTags<S["state"], NoInfer<A[Name]>>>) => unknown
  }
}): Activity<"effects", S> => define("effects", { feature: stream, config })

/** Describe the jobs owned by a snapshot. Equal keys retain their original job. */
export const work = <S extends MachineSpec>(
  config: (state: S["state"], work: Work<SpecEvents<S>, SpecDeps<S>>) => undefined,
): Activity<"work", S> => define("work", { feature: keyed, config })
