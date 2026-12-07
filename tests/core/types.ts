// Compile-time checks, run by `pnpm typecheck`: each `@ts-expect-error` fails the typecheck
// if the line below it compiles. The checks call `door` directly: `expectTypeOf(door).toBeCallableWith`
// would check against the widest graph and let every move through.
import type { Readable } from "svelte/store"
import { expectTypeOf } from "vitest"

import {
  actor,
  machine,
  type EventOf,
  type Machine,
  type OutputOf,
  type StateOf,
  type Variant,
} from "../../src/index.ts"
import { searchMachine, type Event, type State } from "../search.ts"
import { cartMachine, type Cart, type CartEvent, type CartOutput } from "../shop.ts"

type Door = { _tag: "open" } | { _tag: "closed"; locked: boolean } | { _tag: "welded" }
type Push = { _tag: "push" } | { _tag: "weld" }

const door = machine<Door, Push>()

// An actor is a Svelte readable store, so `$search` works in markup.
expectTypeOf(actor(searchMachine)).toExtend<Readable<State>>()

// The graph keeps each state's literal exits.
expectTypeOf(searchMachine.graph.idle).toEqualTypeOf<readonly ["loading"]>()

// Exported type helpers extract unions from machines and actors.
expectTypeOf<StateOf<typeof searchMachine>>().toEqualTypeOf<State>()
expectTypeOf<EventOf<typeof searchMachine>>().toEqualTypeOf<Event>()
expectTypeOf<OutputOf<typeof searchMachine>>().toEqualTypeOf<never>()
expectTypeOf<OutputOf<typeof cartMachine>>().toEqualTypeOf<CartOutput>()
expectTypeOf<StateOf<ReturnType<typeof actor<Cart, CartEvent, CartOutput>>>>().toEqualTypeOf<Cart>()
expectTypeOf<
  EventOf<ReturnType<typeof actor<Cart, CartEvent, CartOutput>>>
>().toEqualTypeOf<CartEvent>()
expectTypeOf<Variant<State, "loading">>().toEqualTypeOf<{
  readonly _tag: "loading"
  readonly query: string
}>()

// Narrowed `transition` return type from a narrowed state.
const idleStep = searchMachine.transition({ _tag: "idle" }, { _tag: "search", query: "ts" })
if (idleStep._tag === "entered" || idleStep._tag === "stayed") {
  expectTypeOf(idleStep.state).toEqualTypeOf<Variant<State, "idle" | "loading">>()
}

// Specific machines still assign to wide `Machine<S, E>`.
const acceptWide = <S extends { readonly _tag: string }, E extends { readonly _tag: string }>(
  _m: Machine<S, E>,
) => {}
acceptWide(searchMachine)

// `onOutput` is required when `O` is declared, and disallowed when `O` is `never`.
// @ts-expect-error cartMachine declares CartOutput so `options.onOutput` is required
actor(cartMachine)
// @ts-expect-error cartMachine requires `onOutput` in options
actor(cartMachine, {})
actor(cartMachine, { onOutput: (output) => expectTypeOf(output).toEqualTypeOf<CartOutput>() })
// @ts-expect-error searchMachine emits no outputs so `onOutput` is disallowed
actor(searchMachine, { onOutput: () => {} })

// A guard returns `state` to refuse an event, and a final state may still update itself.
door({
  initial: { _tag: "open" },
  states: {
    open: { to: ["closed"], on: { push: () => ({ _tag: "closed", locked: false }) } },
    closed: {
      to: ["open", "welded"],
      on: {
        push: (state) => (state.locked ? state : { _tag: "open" }),
        weld: () => ({ _tag: "welded" }),
      },
    },
    welded: { to: [], on: { weld: () => ({ _tag: "welded" }) } },
  },
})

door({
  initial: { _tag: "open" },
  // @ts-expect-error every state tag must be handled: `welded` is missing
  states: { open: { to: ["closed"] }, closed: { to: [] } },
})

door({
  initial: { _tag: "open" },
  // @ts-expect-error `ajar` is not a state
  states: { open: { to: [] }, closed: { to: [] }, welded: { to: [] }, ajar: { to: [] } },
})

door({
  initial: { _tag: "open" },
  states: {
    // @ts-expect-error `to` only names other states: `clsoed` is not one
    open: { to: ["clsoed"] },
    closed: { to: [] },
    welded: { to: [] },
  },
})

door({
  initial: { _tag: "open" },
  states: {
    // @ts-expect-error a state cannot list itself in `to`
    open: { to: ["open"] },
    closed: { to: [] },
    welded: { to: [] },
  },
})

door({
  initial: { _tag: "open" },
  states: {
    // @ts-expect-error `open` may only move to `closed`
    open: { to: ["closed"], on: { push: () => ({ _tag: "welded" }) } },
    closed: { to: [] },
    welded: { to: [] },
  },
})

door({
  initial: { _tag: "open" },
  states: {
    open: { to: [] },
    closed: { to: [] },
    // @ts-expect-error a final state cannot leave
    welded: { to: [], on: { push: () => ({ _tag: "open" }) } },
  },
})

door({
  initial: { _tag: "open" },
  states: {
    // @ts-expect-error an unknown event tag is rejected: `pull` is not an event
    open: { to: ["closed"], on: { pull: () => ({ _tag: "closed", locked: false }) } },
    closed: { to: [] },
    welded: { to: [] },
  },
})

door({
  initial: { _tag: "open" },
  states: {
    // @ts-expect-error `restart` only names events: `pull` is not one
    open: { to: [], restart: ["pull"] },
    closed: { to: [] },
    welded: { to: [] },
  },
})

door({
  initial: { _tag: "open" },
  states: {
    // @ts-expect-error `catch` is not allowed without `run`
    open: { to: [], catch: () => ({ _tag: "push" }) },
    closed: { to: [] },
    welded: { to: [] },
  },
})

door({
  initial: { _tag: "open" },
  on: {
    // @ts-expect-error `welded` has `to: []`, so a top-level handler cannot move to `closed`
    push: () => ({ _tag: "closed", locked: false }),
  },
  states: {
    open: { to: ["closed"] },
    closed: { to: ["open"] },
    welded: { to: [] },
  },
})
