import type { Tagged, Variant } from "./match.ts"
import type { EventInput, Graph, MachineSpec, Step } from "./types.ts"

type Overlap<Spec extends MachineSpec> = "internal" extends keyof Spec
  ? Extract<Spec["internal"], Tagged>["_tag"] & Spec["event"]["_tag"]
  : never

export type DistinctEvents<Spec extends MachineSpec> = [Overlap<Spec>] extends [never]
  ? unknown
  : { readonly [K in Overlap<Spec> as `Event "${K}" cannot also be internal`]: never }

type Keys<T> = T extends unknown ? keyof T : never

type SharedEntry<Entry> = Entry & (Keys<Entry> extends "from" | "handle" ? unknown : never)

// Pick only the on property to preserve excess-property checks on the definition.
// Mapping through Key (as in Pick) preserves optionality of the block and its handlers.
type Handlers<
  E extends Tagged,
  Owner,
  Key extends keyof Owner,
  Scope extends "local" | "shared",
> = {
  readonly [P in Key]: {
    readonly [T in keyof Owner[P]]: T extends E["_tag"]
      ? Scope extends "local"
        ? Owner[P][T]
        : SharedEntry<Owner[P][T]>
      : never
  }
}

export type Returns<S extends Tagged, E extends Tagged, Local, Shared, Overrides> = {
  readonly states: {
    readonly [K in keyof Local & S["_tag"]]: Handlers<E, Local[K], keyof Local[K] & "on", "local">
  } & {
    // A union can omit on in one branch. Capture possible local overrides
    // separately, since keyof Local[K] sees only properties common to every branch.
    readonly [K in keyof Overrides & S["_tag"]]: {
      readonly on?: { readonly [T in keyof Overrides[K]]: T extends E["_tag"] ? unknown : never }
    }
  }
} & Handlers<E, Shared, keyof Shared & "on", "shared">

// Only undefined refuses. A same-tag result may restart its timer or effect.
// Map the return tag back to the domain variant so literal payloads cannot over-narrow it.
type TagOutcome<
  S extends Tagged,
  O,
  K extends S["_tag"],
  Tag extends S["_tag"],
> = Tag extends S["_tag"]
  ? [K & Tag] extends [never]
    ? Extract<Step<Variant<S, Tag>, O>, { _tag: "entered" }>
    : Exclude<Step<Variant<S, Tag>, O>, { _tag: "ignored" | "refused" }>
  : never

type Outcome<S extends Tagged, O, K extends S["_tag"], Result> = Result extends (
  ...args: never[]
) => infer R
  ? Outcome<S, O, K, R>
  : Result extends S["_tag"]
    ? TagOutcome<S, O, K, Result>
    : Result extends {
          readonly _tag: infer Tag extends S["_tag"]
        }
      ? TagOutcome<S, O, K, Tag>
      : Result extends undefined
        ? Extract<Step<S, O>, { _tag: "refused" }>
        : Step<S, O>

// S here is bounded by the current node's graph, including for optional or dynamic handlers.
type SharedOutcome<S extends Tagged, O, K extends S["_tag"], Entry> = Entry extends {
  readonly from: infer From
  readonly handle: infer H
}
  ? From extends "*"
    ? Outcome<S, O, K, H>
    : From extends readonly string[]
      ? number extends From["length"]
        ? Step<S, O>
        : K extends From[number]
          ? Outcome<S, O, K, H>
          : { readonly _tag: "ignored" }
      : Step<S, O>
  : Step<S, O>

// An undefined slot falls through to a shared handler or ignored. Only a
// handler that runs and returns undefined can produce a refusal.
type Handler = string | ((...args: never[]) => unknown)

type ForEvent<
  S extends Tagged,
  O,
  K extends S["_tag"],
  T extends string,
  Local,
  Shared,
  Overrides,
> = Local extends { readonly on: Record<T, Handler> }
  ? Outcome<S, O, K, Local["on"][T]>
  : T extends Keys<Overrides>
    ? Step<S, O>
    : Shared extends { readonly on: Record<T, unknown> }
      ? SharedOutcome<S, O, K, Shared["on"][T]>
      : Step<S, O>

// Keep this signature named and exported. Otherwise declaration emit must inline
// every handler branch when a consumer exports a machine or its transition.
export type Transition<
  S extends Tagged,
  E extends Tagged,
  O,
  G extends Graph<S>,
  Local,
  Shared,
  Overrides,
> = <Current extends S, const T extends E["_tag"]>(
  state: Current,
  event: EventInput<E> & (T | { readonly _tag: T }),
) => Current extends S
  ? ForEvent<
      Variant<S, Current["_tag"] | G[Current["_tag"]][number]>,
      O,
      Current["_tag"],
      T,
      Local[Current["_tag"] & keyof Local],
      Shared,
      Overrides[Current["_tag"] & keyof Overrides]
    >
  : never
