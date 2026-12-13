// Compile-time checks, run by `pnpm typecheck`: each `@ts-expect-error` fails the typecheck
// if the line below it compiles. The checks call `door` directly: `expectTypeOf(door).toBeCallableWith`
// would check against the widest graph and let every move through.
import type { Readable } from "svelte/store"
import { expectTypeOf } from "vitest"
import type { ShallowRef } from "vue"

import { useActor as useReactActor, useMachine as useReact } from "../../src/adapters/react.ts"
import {
  createActor as createSolidActor,
  createMachine as createSolid,
} from "../../src/adapters/solid.ts"
import {
  createActor as createSvelteActor,
  createMachine as createSvelte,
} from "../../src/adapters/svelte.ts"
import { useActor as useVueActor, useMachine as useVue } from "../../src/adapters/vue.ts"
import { verify, type Report, type VerifyOptions } from "../../src/verify.ts"
import {
  actor,
  withWork,
  after,
  effect,
  invoke,
  match,
  matches,
  type Actor,
  type Definition,
  type DepsOf,
  type EventOf,
  type InvokesOf,
  type Machine,
  type OutputMeta,
  type OutputOf,
  type StateOf,
  type StepRecord,
  type Tagged,
  type Variant,
} from "../../src/work.ts"
import { searchMachine, type Event, type State } from "../search.ts"
import { cartMachine, type Cart, type CartEvent, type CartOutput } from "../shop.ts"

const machine = withWork({ after, effect, invoke })

type Door = { _tag: "open" } | { _tag: "closed"; locked: boolean } | { _tag: "welded" }
type Push = { _tag: "push" } | { _tag: "weld" }

const door = machine<{ state: Door; event: Push }>()

// An actor is a Svelte readable store, so `$search` works in markup.
expectTypeOf(actor(searchMachine)).toExtend<Readable<State>>()

// The graph keeps each state's normalized literal exits (including single-tag `to` and omitted `to`).
expectTypeOf(searchMachine.graph.idle).toEqualTypeOf<readonly ["loading"]>()
expectTypeOf(cartMachine.graph.paid).toEqualTypeOf<readonly []>()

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
expectTypeOf(idleStep._tag).toEqualTypeOf<"entered">()
expectTypeOf(idleStep.state).toEqualTypeOf<Variant<State, "loading">>()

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

// `deps` + plain-object `invoke` + `after` + scoped `on` + bare-tag shorthands: full inference checks.
type Payment =
  | { readonly _tag: "idle" }
  | { readonly _tag: "paying"; readonly invoice: string }
  | { readonly _tag: "confirming"; readonly invoice: string }
  | { readonly _tag: "redirecting"; readonly invoice: string }

type PaymentEvent = { readonly _tag: "pay"; readonly invoice: string } | { readonly _tag: "cancel" }

type PaymentOutput =
  | { readonly _tag: "redirect"; readonly url: string }
  | { readonly _tag: "payFailed"; readonly error: unknown }
  | { readonly _tag: "settled" }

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
  initial: "idle",
  on: {
    cancel: {
      from: ["paying", "confirming"],
      handle: (state) => {
        expectTypeOf(state.invoice).toEqualTypeOf<string>()
        if (state.invoice === "locked") return
        return "idle"
      },
    },
  },
  states: {
    idle: {
      to: "paying",
      on: { pay: (_, { invoice }) => ({ _tag: "paying", invoice }) },
    },
    paying: {
      to: ["idle", "confirming"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.pay(invoice, { signal }),
          done: ({ invoice }, result, emit) => {
            expectTypeOf(result).toEqualTypeOf<"paid" | "challenged">()
            if (result === "challenged") return { _tag: "confirming", invoice }
            emit("settled")
            return "idle"
          },
          fail: (_, error, emit) => {
            emit({ _tag: "payFailed", error })
            return "idle"
          },
        }),
    },
    confirming: {
      to: ["idle", "redirecting"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.confirm(invoice, { signal }),
          done: ({ invoice }, result, emit) => {
            if (result._tag === "paid") {
              emit("settled")
              return "idle"
            }
            emit({ _tag: "redirect", url: result.url })
            return { _tag: "redirecting", invoice }
          },
          fail: (_, error, emit) => {
            emit({ _tag: "payFailed", error })
            return "idle"
          },
        }),
    },
    redirecting: {
      to: "idle",
      after: {
        ms: (state) => state.invoice.length * 1000,
        to: "idle",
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
  settled: () => {},
}

// `deps` and `onOutput` are both required on `actor` and every framework adapter.
// @ts-expect-error deps is required
actor(paymentMachine, { onOutput: paymentOutputs })
// @ts-expect-error onOutput is required
actor(paymentMachine, { deps: fakePaymentDeps })
const paymentActor = actor(paymentMachine, {
  initial: () => "idle",
  deps: fakePaymentDeps,
  onOutput: paymentOutputs,
})
actor(paymentMachine, {
  initial: "idle",
  deps: fakePaymentDeps,
  onOutput: paymentOutputs,
})
// @ts-expect-error `paying` has required `invoice` field, so bare string `initial` is disallowed
actor(paymentMachine, { initial: "paying", deps: fakePaymentDeps, onOutput: paymentOutputs })

// String shorthand works for bare events (`cancel`), and is rejected for payloaded events (`pay`).
paymentActor.send("cancel")
paymentActor.can("cancel")
const paying = paymentMachine.transition({ _tag: "idle" }, { _tag: "pay", invoice: "1" })
expectTypeOf(paying.state).toEqualTypeOf<Variant<Payment, "paying">>()
const cancelled = paymentMachine.transition(paying.state, "cancel")
expectTypeOf(cancelled._tag).toEqualTypeOf<"entered" | "refused">()
if (cancelled._tag === "entered")
  expectTypeOf(cancelled.state).toEqualTypeOf<Variant<Payment, "idle">>()
// @ts-expect-error a payment has no amount field
paymentMachine.transition({ _tag: "idle" }, { _tag: "pay", invoice: "1", amount: 10 })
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

// Scoped `on` prevents spreading `state` into an illegal or malformed variant, and accepts bare target tags.
machine<{ state: Payment; event: PaymentEvent }>()({
  initial: "idle",
  on: {
    cancel: { from: ["paying", "confirming"], handle: "idle" },
  },
  states: {
    idle: { to: "paying" },
    paying: { to: ["idle", "confirming"] },
    confirming: { to: ["idle", "redirecting"] },
    redirecting: { to: "idle" },
  },
})

machine<{ state: Payment; event: PaymentEvent }>()({
  initial: "idle",
  on: {
    cancel: {
      from: ["paying", "confirming"],
      // @ts-expect-error paying cannot move to redirecting even via `{ ...state, _tag }` spread
      handle: (state) => ({ ...state, _tag: "redirecting" as const }),
    },
  },
  states: {
    idle: { to: "paying" },
    paying: { to: ["idle", "confirming"] },
    confirming: { to: ["idle", "redirecting"] },
    redirecting: { to: "idle" },
  },
})

// `ExtractInvokes` preserves `Promise<any>`, `Promise<unknown>`, `Promise<void>`, and `Promise<string | void>`.
type FetchState =
  | { readonly _tag: "loading" }
  | { readonly _tag: "done" }
  | { readonly _tag: "err" }
const fetchAny = machine<{ state: FetchState; event: { readonly _tag: "go" } }>()({
  initial: "loading",
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          // oxlint-disable-next-line typescript/no-explicit-any
          run: async (): Promise<any> => ({ ok: true }),
          done: "done",
          fail: "err",
        }),
    },
    done: {},
    err: {},
  },
})
verify(fetchAny, {
  events: [],
  // @ts-expect-error `Promise<any>` still requires explicit `done` samples
  invokes: { loading: {} },
})
verify(fetchAny, { events: [], invokes: { loading: { done: [{ ok: true }] } } })

const fetchUnknown = machine<{ state: FetchState; event: { readonly _tag: "go" } }>()({
  initial: "loading",
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          run: async (): Promise<unknown> => "raw",
          done: "done",
          fail: "err",
        }),
    },
    done: {},
    err: {},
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
  initial: "loading",
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          run: async (): Promise<string | void> => undefined,
          done: (_, result) => {
            expectTypeOf(result).toEqualTypeOf<string | void>()
            return "done"
          },
          fail: "err",
        }),
    },
    done: {},
    err: {},
  },
})
verify(fetchMaybeVoid, {
  events: [],
  // @ts-expect-error `Promise<string | void>` requires explicit `done` samples
  invokes: { loading: {} },
})

const fetchVoid = machine<{ state: FetchState; event: { readonly _tag: "go" } }>()({
  initial: "loading",
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          run: async () => {},
          done: "done",
          fail: "err",
        }),
    },
    done: {},
    err: {},
  },
})
verify(fetchVoid, { events: [], invokes: { loading: {} } })

// Non-Promise `invoke.run` reports its compile error directly on `run`.
machine<{ state: FetchState; event: { readonly _tag: "go" } }>()({
  initial: "loading",
  states: {
    loading: {
      to: ["done", "err"],
      invoke: (task) =>
        task({
          // @ts-expect-error `invoke.run` must return a Promise
          run: () => 42,
          done: "done",
          fail: "err",
        }),
    },
    done: {},
    err: {},
  },
})

// `verify` requires typed `invokes` samples for machines with `invoke` and accepts bare event strings.
// @ts-expect-error invokes is required for paymentMachine
verify(paymentMachine, { events: [] })
verify(paymentMachine, {
  events: [{ _tag: "pay", invoice: "1" }, "cancel"],
  invokes: {
    paying: { done: ["paid", "challenged"] },
    confirming: { done: [{ _tag: "paid" }, { _tag: "redirect", url: "https://example.com" }] },
  },
  goal: (s) => s._tag === "idle",
  from: "idle",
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

// A guard returns `undefined` (bare `return`) to refuse an event; omitting `to` marks a final state.
door({
  initial: "open",
  states: {
    open: { to: "closed", on: { push: () => ({ _tag: "closed", locked: false }) } },
    closed: {
      to: ["open", "welded"],
      on: {
        push: (state) => {
          if (state.locked) return
          return "open"
        },
        weld: "welded",
      },
    },
    welded: { on: { weld: "welded" } },
  },
})

// Target states with required fields reject bare string shorthand (static or returned).
door({
  initial: "open",
  states: {
    // @ts-expect-error `closed` requires `{ locked: boolean }`
    open: { to: "closed", on: { push: "closed" } },
    closed: {},
    welded: {},
  },
})

door({
  initial: "open",
  states: {
    // @ts-expect-error `closed` requires `{ locked: boolean }`
    open: { to: "closed", on: { push: () => "closed" } },
    closed: {},
    welded: {},
  },
})

// Bare `initial` rejects states with required fields.
door({
  // @ts-expect-error `closed` requires `{ locked: boolean }`
  initial: "closed",
  states: { open: {}, closed: {}, welded: {} },
})

// Bare `emit` rejects outputs with required fields.
machine<{
  state: { readonly _tag: "a" }
  event: { readonly _tag: "go" }
  output: { readonly _tag: "ping" } | { readonly _tag: "msg"; readonly text: string }
}>()({
  initial: "a",
  states: {
    a: {
      on: {
        go: (_, __, emit) => {
          emit("ping")
          // @ts-expect-error `msg` requires `{ text: string }`
          emit("msg")
          return "a"
        },
      },
    },
  },
})

door({
  initial: "open",
  // @ts-expect-error every state tag must be handled: `welded` is missing
  states: { open: { to: "closed" }, closed: {} },
})

door({
  initial: "open",
  // @ts-expect-error `ajar` is not a state
  states: { open: {}, closed: {}, welded: {}, ajar: {} },
})

door({
  initial: "open",
  states: {
    // @ts-expect-error `to` only names other states: `clsoed` is not one
    open: { to: ["clsoed"] },
    closed: {},
    welded: {},
  },
})

door({
  initial: "open",
  states: {
    // @ts-expect-error a state cannot list itself in `to` (array)
    open: { to: ["open"] },
    closed: {},
    welded: {},
  },
})

door({
  initial: "open",
  states: {
    // @ts-expect-error a state cannot list itself in `to` (single tag)
    open: { to: "open" },
    closed: {},
    welded: {},
  },
})

door({
  initial: "open",
  states: {
    // @ts-expect-error `open` may only move to `closed`
    open: { to: "closed", on: { push: "welded" } },
    closed: {},
    welded: {},
  },
})

door({
  initial: "open",
  states: {
    open: {},
    closed: {},
    // @ts-expect-error an omitted-`to` final state cannot leave
    welded: { on: { push: "open" } },
  },
})

door({
  initial: "open",
  states: {
    open: {},
    closed: {},
    // @ts-expect-error an explicit `to: []` final state cannot leave
    welded: { to: [], on: { push: () => ({ _tag: "open" }) } },
  },
})

door({
  initial: "open",
  states: {
    // @ts-expect-error an unknown event tag is rejected: `pull` is not an event
    open: { to: "closed", on: { pull: () => ({ _tag: "closed", locked: false }) } },
    closed: {},
    welded: {},
  },
})

door({
  initial: "open",
  states: {
    open: {
      after: {
        ms: 100,
        to: "open",
        // @ts-expect-error `resetOn` only names events: `pull` is not one
        resetOn: ["pull"],
      },
    },
    closed: {},
    welded: {},
  },
})

door({
  initial: "open",
  on: {
    push: {
      from: ["open", "welded"],
      // @ts-expect-error `welded` has no `to`, so a scoped handler cannot move to `closed`
      handle: () => ({ _tag: "closed", locked: false }),
    },
  },
  states: {
    open: { to: "closed" },
    closed: { to: "open" },
    welded: {},
  },
})

door({
  initial: "open",
  on: {
    push: {
      from: "*",
      // @ts-expect-error `welded` has no `to`, so `from: "*"` cannot move to `closed`
      handle: () => ({ _tag: "closed", locked: false }),
    },
  },
  states: {
    open: { to: "closed" },
    closed: { to: "open" },
    welded: {},
  },
})

door({
  initial: "open",
  states: {
    open: {
      to: "closed",
      // @ts-expect-error `after.to` cannot move to `welded`
      after: { ms: 100, to: "welded" },
    },
    closed: {},
    welded: {},
  },
})

// BareEventTag: accepts optional-only payloads, rejects required, required `T | undefined`, and multi-shape same-tag unions.
type BareTestEvent =
  | { readonly _tag: "opt"; readonly note?: string }
  | { readonly _tag: "req"; readonly note: string }
  | { readonly _tag: "reqUndef"; readonly note: string | undefined }
  | { readonly _tag: "multi"; readonly x: number }
  | { readonly _tag: "multi"; readonly y: string }

const bareMachine = machine<{ state: { readonly _tag: "a" }; event: BareTestEvent }>()({
  initial: "a",
  states: { a: {} },
})
const bareActor = actor(bareMachine)
bareActor.send("opt")
bareActor.can("opt")
bareMachine.transition({ _tag: "a" }, "opt")
// @ts-expect-error required payload cannot use string shorthand
bareActor.send("req")
// @ts-expect-error required `string | undefined` cannot use string shorthand
bareActor.send("reqUndef")
// @ts-expect-error multi-shape same-tag union cannot use string shorthand
bareActor.send("multi")
// @ts-expect-error multi-shape same-tag union cannot use string shorthand on `can`
bareActor.can("multi")

// `AfterConfig["ms"]` accepts static `number | undefined`, and `after.to` can return `undefined` to refuse.
door({
  initial: "open",
  states: {
    open: {
      to: "closed",
      after: {
        ms: undefined as number | undefined,
        to: () => undefined,
      },
    },
    closed: {},
    welded: {},
  },
})

// `machine.done` enforces `Inv[K]` for narrowed single-tag states, accepts `unknown` for wide unions,
// and narrows return `Step` via `G` for `done`/`fail`/`after`.
const payingDone = paymentMachine.done({ _tag: "paying", invoice: "inv-1" }, "paid")
if (payingDone._tag === "entered" || payingDone._tag === "stayed") {
  expectTypeOf(payingDone.state).toEqualTypeOf<Variant<Payment, "paying" | "idle" | "confirming">>()
}
// @ts-expect-error wrong invoke result for `paying`
paymentMachine.done({ _tag: "paying", invoice: "inv-1" }, "wrong")
// Non-invoking state accepts `unknown` (returns `ignored` at runtime).
paymentMachine.done({ _tag: "idle" }, "anything")

const checkWideDone = (s: Payment, raw: unknown) => {
  const step = paymentMachine.done(s, raw)
  expectTypeOf(step._tag).toEqualTypeOf<"entered" | "stayed" | "refused" | "ignored">()
}
void checkWideDone

const payingFail = paymentMachine.fail({ _tag: "paying", invoice: "inv-1" }, new Error("boom"))
if (payingFail._tag === "entered" || payingFail._tag === "stayed") {
  expectTypeOf(payingFail.state).toEqualTypeOf<Variant<Payment, "paying" | "idle" | "confirming">>()
}
const redirAfter = paymentMachine.after({ _tag: "redirecting", invoice: "inv-1" })
if (redirAfter._tag === "entered" || redirAfter._tag === "stayed") {
  expectTypeOf(redirAfter.state).toEqualTypeOf<Variant<Payment, "redirecting" | "idle">>()
}

// Concrete invoking machines assign to wide `Machine<S, E, O, R>` and pass to `actor`, `verify`, and adapters.
acceptWide(fetchVoid)
// Intentionally verifying that `InvokesOf<Machine<S, E>>` resolves to the empty invoke map, not `any`.
// oxlint-disable-next-line typescript/no-generated-empty-object-type
expectTypeOf<keyof InvokesOf<Machine<Door, Push>>>().toEqualTypeOf<never>()
const widePaymentMachine: Machine<Payment, PaymentEvent, PaymentOutput, PaymentDeps> =
  paymentMachine
actor(widePaymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })
useReact(widePaymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })
useVue(widePaymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })
createSolid(widePaymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })
createSvelte(widePaymentMachine, { deps: fakePaymentDeps, onOutput: paymentOutputs })

// `Actor<S, E, O = Tagged>` compatibility and `OutputOf` extraction.
const cartActor = actor(cartMachine, {
  onOutput: (output, meta) => {
    expectTypeOf(output).toEqualTypeOf<CartOutput>()
    expectTypeOf(meta).toEqualTypeOf<OutputMeta>()
  },
})
const wideCartActor: Actor<Cart, CartEvent> = cartActor
useReactActor(wideCartActor)
useVueActor(wideCartActor)
createSolidActor(wideCartActor)
createSvelteActor(wideCartActor)

expectTypeOf<OutputOf<typeof cartActor>>().toEqualTypeOf<CartOutput>()
expectTypeOf<OutputOf<ReturnType<typeof actor<State, Event>>>>().toEqualTypeOf<never>()
expectTypeOf<OutputOf<Actor<Cart, CartEvent>>>().toEqualTypeOf<Tagged>()
expectTypeOf<OutputOf<{}>>().toEqualTypeOf<never>()
expectTypeOf<StateOf<typeof cartActor>>().toEqualTypeOf<Cart>()
expectTypeOf<EventOf<typeof cartActor>>().toEqualTypeOf<CartEvent>()

// `waitFor` narrows by tag, tag list, or state guard; `waitForStep` narrows `StepRecord`.
expectTypeOf(cartActor.waitFor("paid")).toEqualTypeOf<Promise<Variant<Cart, "paid">>>()
expectTypeOf(cartActor.waitFor(["cart", "paying"])).toEqualTypeOf<
  Promise<Variant<Cart, "cart" | "paying">>
>()
expectTypeOf(cartActor.waitFor((s) => s._tag === "cart" && s.items > 2)).toEqualTypeOf<
  Promise<Cart>
>()
const isPaying = (s: Cart): s is Variant<Cart, "paying"> => s._tag === "paying"
expectTypeOf(cartActor.waitFor(isPaying)).toEqualTypeOf<Promise<Variant<Cart, "paying">>>()
// @ts-expect-error empty tag list is disallowed in `waitFor`
void cartActor.waitFor([])
// @ts-expect-error unknown state tag in `waitFor`
void cartActor.waitFor("unknown")

const waitStepPred = cartActor.waitForStep((record) => {
  expectTypeOf(record).toEqualTypeOf<StepRecord<Cart, CartEvent, CartOutput>>()
  return record.step._tag === "entered"
})
expectTypeOf(waitStepPred).toEqualTypeOf<Promise<StepRecord<Cart, CartEvent, CartOutput>>>()

type EnteredPaid = StepRecord<Cart, CartEvent, CartOutput> & {
  readonly step: { readonly _tag: "entered"; readonly state: Variant<Cart, "paid"> }
}
const isEnteredPaid = (r: StepRecord<Cart, CartEvent, CartOutput>): r is EnteredPaid =>
  r.step._tag === "entered" && r.step.state._tag === "paid"
const waitStepGuard = cartActor.waitForStep(isEnteredPaid)
expectTypeOf(waitStepGuard).toEqualTypeOf<Promise<EnteredPaid>>()

// Top-level scoped `effect`: narrows `state` to `from`, supports `key`, rejects unknown tags and malformed entries;
// per-state `invoke` + `effect` remains rejected.
const scopedEffectMachine = machine<{
  state: Payment
  event: PaymentEvent
  deps: PaymentDeps
}>()({
  initial: "idle",
  effect: {
    active: {
      from: ["paying", "confirming"],
      key: (state) => {
        expectTypeOf(state).toEqualTypeOf<Variant<Payment, "paying" | "confirming">>()
        return state.invoice
      },
      start: (state, scope) => {
        expectTypeOf(state).toEqualTypeOf<Variant<Payment, "paying" | "confirming">>()
        expectTypeOf(scope.deps).toEqualTypeOf<PaymentDeps>()
      },
      catch: () => "cancel",
    },
    all: {
      from: "*",
      start: (state) => {
        expectTypeOf(state).toEqualTypeOf<Payment>()
      },
    },
  },
  states: {
    idle: { to: "paying" },
    paying: { to: ["idle", "confirming"] },
    confirming: { to: ["idle", "redirecting"] },
    redirecting: { to: "idle" },
  },
})
void scopedEffectMachine

door({
  initial: "open",
  effect: {
    // @ts-expect-error unknown state tag in `effect.from`
    bad: { from: ["ajar"], start: () => {} },
  },
  states: { open: {}, closed: {}, welded: {} },
})

door({
  initial: "open",
  effect: {
    // @ts-expect-error `undefined` entry in `effect` is disallowed
    watch: undefined,
  },
  states: { open: {}, closed: {}, welded: {} },
})

door({
  initial: "open",
  effect: {
    // @ts-expect-error `from: undefined` is disallowed
    watch: { from: undefined, start: () => {} },
  },
  states: { open: {}, closed: {}, welded: {} },
})

door({
  initial: "open",
  // @ts-expect-error numeric key missing `start` is disallowed
  effect: {
    123: { from: ["open"] },
  },
  states: { open: {}, closed: {}, welded: {} },
})

// 7-argument Definition annotation remains valid.
type SevenArgDef = Definition<
  Door,
  Push,
  never,
  never,
  { open: "closed"; closed: readonly []; welded: readonly [] },
  Record<string, never>,
  Record<string, never>
>
const sevenArgCheck = (d: SevenArgDef) => d.initial
void sevenArgCheck

// Per-state `invoke` and `effect` remain mutually exclusive.
door({
  initial: "open",
  states: {
    // @ts-expect-error per-state `invoke` and `effect` cannot coexist
    open: {
      to: "closed",
      invoke: (task) =>
        task({
          run: async () => 1,
          done: () => ({ _tag: "closed", locked: false }),
          fail: "open",
        }),
      effect: () => {},
    },
    closed: {},
    welded: {},
  },
})

// Arbitrary state counts (26+ states) preserve `to` enforcement, `effect`, `invoke`, `InvokesOf`, and `verify`.
type LargeState =
  | { readonly _tag: "s01" }
  | { readonly _tag: "s02" }
  | { readonly _tag: "s03" }
  | { readonly _tag: "s04" }
  | { readonly _tag: "s05" }
  | { readonly _tag: "s06" }
  | { readonly _tag: "s07" }
  | { readonly _tag: "s08" }
  | { readonly _tag: "s09" }
  | { readonly _tag: "s10" }
  | { readonly _tag: "s11" }
  | { readonly _tag: "s12" }
  | { readonly _tag: "s13" }
  | { readonly _tag: "s14" }
  | { readonly _tag: "s15" }
  | { readonly _tag: "s16" }
  | { readonly _tag: "s17" }
  | { readonly _tag: "s18" }
  | { readonly _tag: "s19" }
  | { readonly _tag: "s20" }
  | { readonly _tag: "s21" }
  | { readonly _tag: "s22" }
  | { readonly _tag: "s23" }
  | { readonly _tag: "s24" }
  | { readonly _tag: "s25"; readonly id: string }
  | { readonly _tag: "s26"; readonly count: number }

const largeMachine = machine<{
  state: LargeState
  event: { readonly _tag: "go" }
  deps: { readonly load: (id: string) => Promise<"ok" | "retry"> }
}>()({
  initial: "s01",
  states: {
    s01: { to: "s02", on: { go: "s02" } },
    s02: { to: "s25", on: { go: () => ({ _tag: "s25", id: "x" }) } },
    s03: {},
    s04: {},
    s05: {},
    s06: {},
    s07: {},
    s08: {},
    s09: {},
    s10: {},
    s11: {},
    s12: {},
    s13: {},
    s14: {},
    s15: {},
    s16: {},
    s17: {},
    s18: {},
    s19: {},
    s20: {},
    s21: {},
    s22: {},
    s23: {},
    s24: {},
    s25: {
      to: ["s01", "s26"],
      invoke: (task) =>
        task({
          run: ({ id }, { deps }) => deps.load(id),
          done: (_, result) => {
            expectTypeOf(result).toEqualTypeOf<"ok" | "retry">()
            return result === "ok" ? "s01" : { _tag: "s26", count: 1 }
          },
          fail: "s01",
        }),
    },
    s26: {
      to: "s01",
      on: { go: "s01" },
      effect: (s) => {
        expectTypeOf(s.count).toEqualTypeOf<number>()
      },
    },
  },
})

expectTypeOf(largeMachine.graph.s24).toEqualTypeOf<readonly []>()
expectTypeOf(largeMachine.graph.s25).toEqualTypeOf<readonly ["s01", "s26"]>()
expectTypeOf(largeMachine.graph.s26).toEqualTypeOf<readonly ["s01"]>()
expectTypeOf<InvokesOf<typeof largeMachine>>().toEqualTypeOf<{ readonly s25: "ok" | "retry" }>()
verify(largeMachine, { events: ["go"], invokes: { s25: { done: ["ok", "retry"] } } })
verify(largeMachine, {
  events: ["go"],
  // @ts-expect-error invalid result literal on 25th state
  invokes: { s25: { done: ["nope"] } },
})
machine<{ state: LargeState; event: { readonly _tag: "go" } }>()({
  initial: "s01",
  states: {
    s01: {},
    s02: {},
    s03: {},
    s04: {},
    s05: {},
    s06: {},
    s07: {},
    s08: {},
    s09: {},
    s10: {},
    s11: {},
    s12: {},
    s13: {},
    s14: {},
    s15: {},
    s16: {},
    s17: {},
    s18: {},
    s19: {},
    s20: {},
    s21: {},
    s22: {},
    s23: {},
    s24: {},
    s25: {},
    // @ts-expect-error `s26` only lists `s01` in `to`, so `s02` is rejected
    s26: { to: "s01", on: { go: "s02" } },
  },
})

// 2-arg `VerifyOptions<S, E>`, 3-arg `VerifyOptions<S, E, Inv>`, and 2-arg `Report<S, E>` work with output-emitting machines.
const cartVerifyOpts: VerifyOptions<Cart, CartEvent> = {
  events: ["add", "pay"],
  goal: (state) => state._tag === "paid",
  transitions: {
    "always ok": (record) => {
      expectTypeOf(record.step._tag).toEqualTypeOf<"entered" | "stayed" | "refused" | "ignored">()
      return true
    },
  },
}
const cartReport: Report<Cart, CartEvent> = verify(cartMachine, cartVerifyOpts)
if (cartReport._tag === "stranded") {
  expectTypeOf(cartReport.stranded[0]?.state).toEqualTypeOf<Cart | undefined>()
}

const paymentVerifyOpts: VerifyOptions<Payment, PaymentEvent, InvokesOf<typeof paymentMachine>> = {
  events: [{ _tag: "pay", invoice: "1" }, "cancel"],
  invokes: {
    paying: { done: ["paid", "challenged"] },
    confirming: { done: [{ _tag: "paid" }] },
  },
}
const paymentReport: Report<Payment, PaymentEvent> = verify(paymentMachine, paymentVerifyOpts)
void paymentReport

// Adapter object returns `{ state, send, can, actor }` and `useActor`/`createActor` `select` overload.
const checkAdapters = () => {
  const reactView = useReact(cartMachine, { onOutput: () => {} })
  expectTypeOf(reactView.state).toEqualTypeOf<Cart>()
  expectTypeOf(reactView.actor).toEqualTypeOf<Actor<Cart, CartEvent, CartOutput>>()

  const reactSelected = useReactActor(cartActor, (s) => s._tag)
  expectTypeOf(reactSelected.state).toEqualTypeOf<Cart["_tag"]>()
  // @ts-expect-error `can` is omitted when `select` is provided
  void reactSelected.can

  const vueView = useVue(cartMachine, { onOutput: () => {} })
  expectTypeOf(vueView.state).toEqualTypeOf<Readonly<ShallowRef<Cart>>>()
  expectTypeOf(vueView.actor).toEqualTypeOf<Actor<Cart, CartEvent, CartOutput>>()

  const vueSelected = useVueActor(cartActor, (s) => s._tag)
  expectTypeOf(vueSelected.state).toEqualTypeOf<Readonly<ShallowRef<Cart["_tag"]>>>()
  // @ts-expect-error `can` is omitted when `select` is provided
  void vueSelected.can

  const solidView = createSolid(cartMachine, { onOutput: () => {} })
  expectTypeOf(solidView.state()).toEqualTypeOf<Cart>()
  expectTypeOf(solidView.actor).toEqualTypeOf<Actor<Cart, CartEvent, CartOutput>>()

  const solidSelected = createSolidActor(cartActor, (s) => s._tag)
  expectTypeOf(solidSelected.state()).toEqualTypeOf<Cart["_tag"]>()
  // @ts-expect-error `can` is omitted when `select` is provided
  void solidSelected.can

  const svelteView = createSvelte(cartMachine, { onOutput: () => {} })
  expectTypeOf(svelteView.state).toEqualTypeOf<Cart>()
  expectTypeOf(svelteView.actor).toEqualTypeOf<Actor<Cart, CartEvent, CartOutput>>()

  const svelteSelected = createSvelteActor(cartActor, (s) => s._tag)
  expectTypeOf(svelteSelected.state).toEqualTypeOf<Cart["_tag"]>()
  // @ts-expect-error `can` is omitted when `select` is provided
  void svelteSelected.can
}
void checkAdapters
