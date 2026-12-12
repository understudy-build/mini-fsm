import type { Tagged, Variant } from "./match.ts"
import type { EventInput, Graph, MachineSpec, Step } from "./types.ts"

type Overlap<Spec extends MachineSpec> = Spec extends { internal: infer I extends Tagged }
  ? I["_tag"] & Spec["event"]["_tag"]
  : never

export type DistinctEvents<Spec extends MachineSpec> = [Overlap<Spec>] extends [never]
  ? unknown
  : { readonly [K in Overlap<Spec> as `Event "${K}" cannot also be internal`]: never }

// Capture only handler results. Inferring the entire definition in an intersection would
// allow unknown state and event names through TypeScript's excess property checks.
export type Returns<S extends Tagged, E extends Tagged, Local, Shared> = {
  readonly states: {
    readonly [K in keyof Local & S["_tag"]]: {
      readonly on?: {
        readonly [T in keyof Local[K]]: T extends E["_tag"] ? Local[K][T] : never
      }
    }
  }
  readonly on?: {
    readonly [T in keyof Shared]: T extends E["_tag"] ? { readonly handle: Shared[T] } : never
  }
}

// Only undefined refuses. A same-tag result may restart its timer or effect.
// Map the return tag back to the domain variant so literal payloads cannot over-narrow it.
type Outcome<S extends Tagged, O, K extends S["_tag"], Result> = Result extends (
  ...args: never[]
) => infer R
  ? Outcome<S, O, K, R>
  : Result extends S["_tag"]
    ? Outcome<S, O, K, { readonly _tag: Result }>
    : Result extends {
          readonly _tag: infer Tag extends S["_tag"]
        }
      ? Tag extends K
        ? Exclude<Step<Variant<S, Tag>, O>, { _tag: "ignored" | "refused" }>
        : Extract<Step<Variant<S, Tag>, O>, { _tag: "entered" }>
      : Result extends undefined
        ? Extract<Step<S, O>, { _tag: "refused" }>
        : Step<S, O>

// Dynamic lists and optional handlers cannot establish that a handler is present.
type SharedOutcome<S extends Tagged, O, K extends S["_tag"], From, Result> = From extends "*"
  ? Outcome<S, O, K, Result>
  : From extends readonly string[]
    ? number extends From["length"]
      ? Step<S, O>
      : K extends From[number]
        ? Outcome<S, O, K, Result>
        : { readonly _tag: "ignored" }
    : Step<S, O>

type ForEvent<
  S extends Tagged,
  O,
  G extends Graph<S>,
  K extends S["_tag"],
  T extends string,
  Local,
  Shared,
  F,
> = T extends keyof Local
  ? Local extends Record<T, unknown>
    ? Outcome<S, O, K, Local[T]>
    : Step<S, O>
  : T extends keyof Shared & keyof F
    ? Shared extends Record<T, unknown>
      ? SharedOutcome<S, O, K, F[T], Shared[T]>
      : Step<S, O>
    : Step<Variant<S, K | G[K][number]>, O>

export type Inferred<
  S extends Tagged,
  E extends Tagged,
  O,
  G extends Graph<S>,
  Local,
  Shared,
  F,
> = {
  readonly transition: <Current extends S, const T extends E["_tag"]>(
    state: Current,
    event: EventInput<E> & (T | { readonly _tag: T }),
  ) => Current extends S
    ? ForEvent<S, O, G, Current["_tag"], T, Local[Current["_tag"] & keyof Local], Shared, F>
    : never
}
