// Compile-time checks, run by `pnpm typecheck`: each `@ts-expect-error` fails the typecheck
// if the line below it compiles. The checks call `door` directly: `expectTypeOf(door).toBeCallableWith`
// would check against the widest graph and let every move through.
import type { Readable } from "svelte/store"
import { expectTypeOf } from "vitest"

import { useMachine as useReact } from "../../src/adapters/react.ts"
import { createMachine as createSolid } from "../../src/adapters/solid.ts"
import { createMachine as createSvelte } from "../../src/adapters/svelte.ts"
import { useMachine as useVue } from "../../src/adapters/vue.ts"
import {
  actor,
  machine,
  match,
  matches,
  type DepsOf,
  type EventOf,
  type InvokesOf,
  type Machine,
  type OutputOf,
  type StateOf,
  type Variant,
} from "../../src/index.ts"
import { verify } from "../../src/verify.ts"
import { searchMachine, type Event, type State } from "../search.ts"
import { cartMachine, type Cart, type CartEvent, type CartOutput } from "../shop.ts"

type Door = { _tag: "open" } | { _tag: "closed"; locked: boolean } | { _tag: "welded" }
type Push = { _tag: "push" } | { _tag: "weld" }

const door = machine<{ state: Door; event: Push }>()

// An actor is a Svelte readable store, so `$search` works in markup.
expectTypeOf(actor(searchMachine)).toExtend<Readable<State>>()

// The graph keeps each state's literal exits.
expectTypeOf(searchMachine.graph.idle).toEqualTypeOf<readonly ["loading"]>()

// Exported type helpers extract unions from machines and actors.
expectTypeOf<StateOf<typeof searchMachine>>().toEqualTypeOf<State>()
expectTypeOf<EventOf<typeof searchMachine>>().toEqualTypeOf<Event>()
expectTypeOf<OutputOf<typeof searchMachine>>().toEqualTypeOf<never>()
expectTypeOf<DepsOf<typeof searchMachine>>().toEqualTypeOf<never>()
expectTypeOf<OutputOf<typeof cartMachine>>().toEqualTypeOf<CartOutput>()
expectTypeOf<StateOf<ReturnType<typeof actor<Cart, CartEvent, CartOutput>>>>().toEqualTypeOf<Cart>()
expectTypeOf<
  EventOf<ReturnType<typeof actor<Cart, CartEvent, CartOutput>>>
>().toEqualTypeOf<CartEvent>()
expectTypeOf<Variant<State, "loading">>().toEqualTypeOf<{
  readonly _tag: "loading"
  readonly query: string
}>()

// `matches` narrows a tagged union to the listed variants, and `match` returns the union of all arm results.
const checkMatches = (s: State) => {
  if (matches(s, "loading", "failure")) {
    expectTypeOf(s).toEqualTypeOf<Variant<State, "loading" | "failure">>()
    const subset = match(s, {
      loading: ({ query }) => query,
      failure: ({ error }) => error.length,
    })
    expectTypeOf(subset).toEqualTypeOf<string | number>()
  }
  const mixed = match(s, {
    idle: () => null,
    loading: ({ query }) => query,
    success: ({ items }) => items.length,
    failure: ({ error }): never => {
      throw new Error(error)
    },
  })
  expectTypeOf(mixed).toEqualTypeOf<string | number | null>()

  // @ts-expect-error `matches` requires at least one tag
  matches(s)

  // @ts-expect-error missing `failure` arm
  match(s, {
    idle: () => 0,
    loading: () => 1,
    success: () => 2,
  })

  match(s, {
    idle: () => 0,
    loading: () => 1,
    success: () => 2,
    failure: () => 3,
    // @ts-expect-error unknown state arm
    extra: () => 4,
  })
}
void checkMatches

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

// `onOutput` is required when `output` is declared, accepts a function or exhaustive map, and is disallowed when omitted.
// @ts-expect-error cartMachine declares CartOutput so `options.onOutput` is required
actor(cartMachine)
// @ts-expect-error cartMachine requires `onOutput` in options
actor(cartMachine, {})
actor(cartMachine, { onOutput: (output) => expectTypeOf(output).toEqualTypeOf<CartOutput>() })
actor(cartMachine, {
  onOutput: {
    toast: ({ message }) => expectTypeOf(message).toEqualTypeOf<string>(),
    track: ({ event }) => expectTypeOf(event).toEqualTypeOf<string>(),
  },
})
actor(cartMachine, {
  // @ts-expect-error exhaustive map requires `track`
  onOutput: {
    toast: () => {},
  },
})
// @ts-expect-error searchMachine emits no outputs so `onOutput` is disallowed
actor(searchMachine, { onOutput: () => {} })
// @ts-expect-error searchMachine declares no deps so `deps` is disallowed
actor(searchMachine, { deps: {} })

// `deps` + `invoke` + `after` + scoped `on`: full inference checks.
type Payment =
  | { readonly _tag: "idle" }
  | { readonly _tag: "paying"; readonly invoice: string }
  | { readonly _tag: "confirming"; readonly invoice: string }
  | { readonly _tag: "redirecting"; readonly invoice: string }

type PaymentEvent = { readonly _tag: "pay"; readonly invoice: string } | { readonly _tag: "cancel" }

type PaymentOutput =
  | { readonly _tag: "redirect"; readonly url: string }
  | { readonly _tag: "payFailed"; readonly error: unknown }

type PaymentDeps = {
  readonly pay: (invoice: string, opts: { signal: AbortSignal }) => Promise<"paid" | "challenged">
  readonly confirm: (
    invoice: string,
    opts: { signal: AbortSignal },
  ) => Promise<{ readonly _tag: "paid" } | { readonly _tag: "redirect"; readonly url: string }>
}

const paymentMachine = machine<{
  state: Payment
  event: PaymentEvent
  output: PaymentOutput
  deps: PaymentDeps
}>()({
  initial: { _tag: "idle" },
  on: {
    cancel: {
      from: ["paying", "confirming"],
      handle: (state) => {
        expectTypeOf(state.invoice).toEqualTypeOf<string>()
        return state.invoice === "locked" ? undefined : { _tag: "idle" }
      },
    },
  },
  states: {
    idle: {
      to: ["paying"],
      on: { pay: (_, { invoice }) => ({ _tag: "paying", invoice }) },
    },
    paying: {
      to: ["idle", "confirming"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.pay(invoice, { signal }),
          done: ({ invoice }, result) => {
            expectTypeOf(result).toEqualTypeOf<"paid" | "challenged">()
            return result === "challenged" ? { _tag: "confirming", invoice } : { _tag: "idle" }
          },
          fail: (_, error, emit) => {
            emit({ _tag: "payFailed", error })
            return { _tag: "idle" }
          },
        }),
    },
    confirming: {
      to: ["idle", "redirecting"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.confirm(invoice, { signal }),
          done: ({ invoice }, result, emit) => {
            if (result._tag === "paid") return { _tag: "idle" }
            emit({ _tag: "redirect", url: result.url })
            return { _tag: "redirecting", invoice }
          },
          fail: (_, error, emit) => {
            emit({ _tag: "payFailed", error })
            return { _tag: "idle" }
          },
        }),
    },
    redirecting: {
      to: ["idle"],
      after: {
        ms: (state) => state.invoice.length * 1000,
        to: () => ({ _tag: "idle" }),
      },
    },
  },
})

expectTypeOf<DepsOf<typeof paymentMachine>>().toEqualTypeOf<PaymentDeps>()
expectTypeOf<InvokesOf<typeof paymentMachine>>().toEqualTypeOf<{
  readonly paying: "paid" | "challenged"
  readonly confirming:
    | { readonly _tag: "paid" }
    | { readonly _tag: "redirect"; readonly url: string }
}>()

const fakePaymentDeps: PaymentDeps = {
  pay: async () => "paid",
  confirm: async () => ({ _tag: "paid" }),
}
const paymentOutputs = {
  redirect: () => {},
  payFailed: () => {},
}

// `deps` and `onOutput` are both required on `actor` and every framework adapter.
// @ts-expect-error deps is required
actor(paymentMachine, { onOutput: paymentOutputs })
// @ts-expect-error onOutput is required
actor(paymentMachine, { deps: fakePaymentDeps })
const paymentActor = actor(paymentMachine, {
  initial: () => ({ _tag: "idle" }),
  deps: fakePaymentDeps,
  onOutput: paymentOutputs,
})
// String shorthand works for bare events (`cancel`), and is rejected for payloaded events (`pay`).
paymentActor.send("cancel")
paymentActor.can("cancel")
paymentMachine.transition({ _tag: "paying", invoice: "1" }, "cancel")
// @ts-expect-error `pay` requires `{ invoice: string }`
paymentActor.send("pay")
// @ts-expect-error `pay` requires `{ invoice: string }`
paymentActor.can("pay")
expectTypeOf<EventOf<typeof paymentMachine>>().toEqualTypeOf<PaymentEvent>()
expectTypeOf<EventOf<typeof paymentActor>>().toEqualTypeOf<PaymentEvent>()

actor(paymentMachine, { deps: () => fakePaymentDeps, onOutput: paymentOutputs })
useReact(paymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })
useVue(paymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })
createSolid(paymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })
createSvelte(paymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })

// `MachineSpec["deps"]` rejects callable types and unions containing functions.
// @ts-expect-error bare function deps is disallowed
machine<{ state: Door; event: Push; deps: () => void }>()
// @ts-expect-error union containing a callable is disallowed
machine<{ state: Door; event: Push; deps: { readonly x: number } | (() => void) }>()

// Scoped `on` prevents spreading `state` into an illegal or malformed variant.
machine<{ state: Payment; event: PaymentEvent }>()({
  initial: { _tag: "idle" },
  on: {
    cancel: {
      from: ["paying", "confirming"],
      // @ts-expect-error paying cannot move to redirecting even via `{ ...state, _tag }` spread
      handle: (state) => ({ ...state, _tag: "redirecting" as const }),
    },
  },
  states: {
    idle: { to: ["paying"] },
    paying: { to: ["idle", "confirming"] },
    confirming: { to: ["idle", "redirecting"] },
    redirecting: { to: ["idle"] },
  },
})

// `ExtractInvokes` preserves `Promise<any>`, `Promise<unknown>`, `Promise<void>`, and `Promise<string | void>`.
type FetchState =
  | { readonly _tag: "loading" }
  | { readonly _tag: "done" }
  | { readonly _tag: "err" }
const fetchAny = machine<{ state: FetchState; event: { readonly _tag: "go" } }>()({
  initial: { _tag: "loading" },
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          // oxlint-disable-next-line typescript/no-explicit-any
          run: async (): Promise<any> => ({ ok: true }),
          done: () => ({ _tag: "done" }),
          fail: () => ({ _tag: "err" }),
        }),
    },
    done: { to: [] },
    err: { to: [] },
  },
})
verify(fetchAny, {
  events: [],
  // @ts-expect-error `Promise<any>` still requires explicit `done` samples
  invokes: { loading: {} },
})
verify(fetchAny, { events: [], invokes: { loading: { done: [{ ok: true }] } } })

const fetchUnknown = machine<{ state: FetchState; event: { readonly _tag: "go" } }>()({
  initial: { _tag: "loading" },
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          run: async (): Promise<unknown> => "raw",
          done: () => ({ _tag: "done" }),
          fail: () => ({ _tag: "err" }),
        }),
    },
    done: { to: [] },
    err: { to: [] },
  },
})
expectTypeOf<InvokesOf<typeof fetchUnknown>>().toEqualTypeOf<{ readonly loading: unknown }>()
verify(fetchUnknown, {
  events: [],
  // @ts-expect-error `Promise<unknown>` requires explicit `done` samples
  invokes: { loading: {} },
})
verify(fetchUnknown, { events: [], invokes: { loading: { done: ["raw"] } } })

const fetchMaybeVoid = machine<{ state: FetchState; event: { readonly _tag: "go" } }>()({
  initial: { _tag: "loading" },
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          run: async (): Promise<string | void> => undefined,
          done: () => ({ _tag: "done" }),
          fail: () => ({ _tag: "err" }),
        }),
    },
    done: { to: [] },
    err: { to: [] },
  },
})
verify(fetchMaybeVoid, {
  events: [],
  // @ts-expect-error `Promise<string | void>` requires explicit `done` samples
  invokes: { loading: {} },
})

const fetchVoid = machine<{ state: FetchState; event: { readonly _tag: "go" } }>()({
  initial: { _tag: "loading" },
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          run: async () => {},
          done: () => ({ _tag: "done" }),
          fail: () => ({ _tag: "err" }),
        }),
    },
    done: { to: [] },
    err: { to: [] },
  },
})
verify(fetchVoid, { events: [], invokes: { loading: {} } })

// `verify` requires typed `invokes` samples for machines with `invoke` and accepts bare event strings.
// @ts-expect-error invokes is required for paymentMachine
verify(paymentMachine, { events: [] })
verify(paymentMachine, {
  events: [{ _tag: "pay", invoice: "1" }, "cancel"],
  invokes: {
    paying: { done: ["paid", "challenged"] },
    confirming: { done: [{ _tag: "paid" }, { _tag: "redirect", url: "https://example.com" }] },
  },
})
verify(paymentMachine, {
  events: [],
  invokes: {
    // @ts-expect-error invalid result literal for paying
    paying: { done: ["unknown"] },
    confirming: { done: [{ _tag: "paid" }] },
  },
})
// @ts-expect-error invokes is disallowed on machines without invoke
verify(searchMachine, { events: [], invokes: {} })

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
    push: {
      from: ["open", "welded"],
      // @ts-expect-error `welded` has `to: []`, so a scoped handler cannot move to `closed`
      handle: () => ({ _tag: "closed", locked: false }),
    },
  },
  states: {
    open: { to: ["closed"] },
    closed: { to: ["open"] },
    welded: { to: [] },
  },
})

door({
  initial: { _tag: "open" },
  on: {
    push: {
      from: "*",
      // @ts-expect-error `welded` has `to: []`, so `from: "*"` cannot move to `closed`
      handle: () => ({ _tag: "closed", locked: false }),
    },
  },
  states: {
    open: { to: ["closed"] },
    closed: { to: ["open"] },
    welded: { to: [] },
  },
})

door({
  initial: { _tag: "open" },
  states: {
    open: {
      to: ["closed"],
      // @ts-expect-error `after.to` cannot move to `welded`
      after: { ms: 100, to: () => ({ _tag: "welded" }) },
    },
    closed: { to: [] },
    welded: { to: [] },
  },
})
