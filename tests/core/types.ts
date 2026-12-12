// Compile-time checks, run by `pnpm typecheck`: each `@ts-expect-error` fails the typecheck
// if the line below it compiles. The checks call `door` directly: `expectTypeOf(door).toBeCallableWith`
// would check against the widest graph and let every move through.
import type { Readable } from "svelte/store"
import { expectTypeOf } from "vitest"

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
import {
  actor,
  machine,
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
} from "../../src/index.ts"
import { verify, type Report, type VerifyOptions } from "../../src/verify.ts"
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

// --- 0.9 type checks ---

// 1. BareEventTag: accepts optional-only payloads, rejects required, required `T | undefined`, and multi-shape same-tag unions.
type BareTestEvent =
  | { readonly _tag: "opt"; readonly note?: string }
  | { readonly _tag: "req"; readonly note: string }
  | { readonly _tag: "reqUndef"; readonly note: string | undefined }
  | { readonly _tag: "multi"; readonly x: number }
  | { readonly _tag: "multi"; readonly y: string }

const bareMachine = machine<{ state: { readonly _tag: "a" }; event: BareTestEvent }>()({
  initial: { _tag: "a" },
  states: { a: { to: [] } },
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

// 2. AfterConfig["ms"] accepts static `number | undefined`.
door({
  initial: { _tag: "open" },
  states: {
    open: {
      to: ["closed"],
      after: { ms: undefined as number | undefined, to: () => ({ _tag: "closed", locked: false }) },
    },
    closed: { to: [] },
    welded: { to: [] },
  },
})

// 3. `machine.done` enforces `Inv[K]` for narrowed single-tag states, accepts `unknown` for wide unions,
//    and narrows return `Step` via `G` for `done`/`fail`/`after`.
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

// 4. `Actor<S, E, O = Tagged>` compatibility and `OutputOf` extraction.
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

// 5. `waitFor` predicate and type-guard overloads infer `StepRecord<S, E, O>` and narrowed `R`.
const waitPred = cartActor.waitFor((record) => {
  expectTypeOf(record).toEqualTypeOf<StepRecord<Cart, CartEvent, CartOutput>>()
  return record.step._tag === "entered"
})
expectTypeOf(waitPred).toEqualTypeOf<Promise<StepRecord<Cart, CartEvent, CartOutput>>>()

type EnteredPaid = StepRecord<Cart, CartEvent, CartOutput> & {
  readonly step: { readonly _tag: "entered"; readonly state: Variant<Cart, "paid"> }
}
const isEnteredPaid = (r: StepRecord<Cart, CartEvent, CartOutput>): r is EnteredPaid =>
  r.step._tag === "entered" && r.step.state._tag === "paid"
const waitGuard = cartActor.waitFor(isEnteredPaid)
expectTypeOf(waitGuard).toEqualTypeOf<Promise<EnteredPaid>>()

// 6. Top-level scoped `run`: narrows `state` to `from`, rejects unknown tags and malformed entries;
//    7-argument `Definition` stays valid; per-state `invoke` + `run` remains rejected.
const scopedRunMachine = machine<{ state: Payment; event: PaymentEvent; deps: PaymentDeps }>()({
  initial: { _tag: "idle" },
  run: {
    active: {
      from: ["paying", "confirming"],
      start: (state, scope) => {
        expectTypeOf(state).toEqualTypeOf<Variant<Payment, "paying" | "confirming">>()
        expectTypeOf(scope.deps).toEqualTypeOf<PaymentDeps>()
      },
      catch: () => ({ _tag: "cancel" }),
    },
    all: {
      from: "*",
      start: (state) => {
        expectTypeOf(state).toEqualTypeOf<Payment>()
      },
    },
  },
  states: {
    idle: { to: ["paying"] },
    paying: { to: ["idle", "confirming"] },
    confirming: { to: ["idle", "redirecting"] },
    redirecting: { to: ["idle"] },
  },
})
void scopedRunMachine

door({
  initial: { _tag: "open" },
  run: {
    // @ts-expect-error unknown state tag in `run.from`
    bad: { from: ["ajar"], start: () => {} },
  },
  states: { open: { to: [] }, closed: { to: [] }, welded: { to: [] } },
})

door({
  initial: { _tag: "open" },
  run: {
    // @ts-expect-error `undefined` entry in `run` is disallowed
    watch: undefined,
  },
  states: { open: { to: [] }, closed: { to: [] }, welded: { to: [] } },
})

door({
  initial: { _tag: "open" },
  run: {
    // @ts-expect-error `from: undefined` is disallowed
    watch: { from: undefined, start: () => {} },
  },
  states: { open: { to: [] }, closed: { to: [] }, welded: { to: [] } },
})

door({
  initial: { _tag: "open" },
  // @ts-expect-error numeric key missing `start` is disallowed
  run: {
    123: { from: ["open"] },
  },
  states: { open: { to: [] }, closed: { to: [] }, welded: { to: [] } },
})

// 7-argument Definition annotation remains valid.
type SevenArgDef = Definition<
  Door,
  Push,
  never,
  never,
  { open: readonly ["closed"]; closed: readonly []; welded: readonly [] },
  Record<string, never>,
  Record<string, never>
>
const sevenArgCheck = (d: SevenArgDef) => d.initial
void sevenArgCheck

// Per-state `invoke` and `run` can now coexist cleanly on the same state.
door({
  initial: { _tag: "open" },
  states: {
    open: {
      to: ["closed"],
      invoke: (task) =>
        task({
          run: async () => 1,
          done: () => ({ _tag: "closed", locked: false }),
          fail: () => ({ _tag: "open" }),
        }),
      run: () => {},
    },
    closed: { to: [] },
    welded: { to: [] },
  },
})

// 7. 2-arg `VerifyOptions<S, E>`, 3-arg `VerifyOptions<S, E, Inv>`, and 2-arg `Report<S, E>` work with output-emitting machines.
const cartVerifyOpts: VerifyOptions<Cart, CartEvent> = {
  events: ["add", "pay"],
  transitions: {
    "always ok": (record) => {
      expectTypeOf(record.step._tag).toEqualTypeOf<"entered" | "stayed" | "refused" | "ignored">()
      return true
    },
  },
}
const cartReport: Report<Cart, CartEvent> = verify(cartMachine, cartVerifyOpts)
void cartReport

const paymentVerifyOpts: VerifyOptions<Payment, PaymentEvent, InvokesOf<typeof paymentMachine>> = {
  events: [{ _tag: "pay", invoice: "1" }, "cancel"],
  invokes: {
    paying: { done: ["paid", "challenged"] },
    confirming: { done: [{ _tag: "paid" }] },
  },
}
const paymentReport: Report<Payment, PaymentEvent> = verify(paymentMachine, paymentVerifyOpts)
void paymentReport

// 8. Adapter 4th return slot / `.actor` exposes `Actor<S, E, O>`.
const checkAdapters = () => {
  const [, sendR, , reactActor] = useReact(cartMachine, { onOutput: () => {} })
  expectTypeOf(reactActor).toEqualTypeOf<Actor<Cart, CartEvent, CartOutput>>()
  expectTypeOf(sendR).returns.toEqualTypeOf<
    ReturnType<Actor<Cart, CartEvent, CartOutput>["send"]>
  >()
  const [, , , vueActor] = useVue(cartMachine, { onOutput: () => {} })
  expectTypeOf(vueActor).toEqualTypeOf<Actor<Cart, CartEvent, CartOutput>>()
  const [, , , solidActor] = createSolid(cartMachine, { onOutput: () => {} })
  expectTypeOf(solidActor).toEqualTypeOf<Actor<Cart, CartEvent, CartOutput>>()
  const svelteView = createSvelte(cartMachine, { onOutput: () => {} })
  expectTypeOf(svelteView.actor).toEqualTypeOf<Actor<Cart, CartEvent, CartOutput>>()
}
void checkAdapters

// --- 1.0 SOTA type checks ---

// 9. `SameTagPatch` allows sound same-tag field updates on non-clique DAGs while rejecting bad fields and `_tag` smuggling.
type DagState =
  | { readonly _tag: "idle"; readonly filter: string; readonly count: number }
  | {
      readonly _tag: "loading"
      readonly filter: string
      readonly count: number
      readonly req: number
    }
  | {
      readonly _tag: "ready"
      readonly filter: string
      readonly count: number
      readonly ok: boolean
    }
  | { readonly _tag: "done" }

type DagEvent =
  | { readonly _tag: "setFilter"; readonly filter: string }
  | { readonly _tag: "escape" }
  | { readonly _tag: "go" }

const dagMachine = machine<{ state: DagState; event: DagEvent }>()({
  initial: { _tag: "idle", filter: "", count: 0 },
  on: {
    setFilter: {
      // Non-clique DAG: `idle` cannot move to `ready` and `ready` cannot move to `idle`,
      // yet `SameTagPatch` allows updating shared `filter` and `count` soundly!
      from: ["idle", "loading", "ready"],
      handle: (state, { filter }) => ({ filter, count: state.count + 1 }),
    },
    escape: (rule) => [
      rule({
        from: ["loading"],
        handle: (s) => ({ _tag: "idle", filter: s.filter, count: s.count }),
      }),
      rule({
        from: ["ready"],
        handle: () => ({ _tag: "done" }),
      }),
    ],
  },
  states: {
    idle: {
      to: ["loading"],
      on: { go: (s) => ({ _tag: "loading", filter: s.filter, count: s.count, req: 1 }) },
    },
    loading: { to: ["ready", "idle"] },
    ready: { to: ["loading", "done"] },
    done: { to: [] },
  },
})
void dagMachine

// Reject non-common field, incompatible type, and `_tag` smuggling in `SameTagPatch`.
machine<{ state: DagState; event: DagEvent }>()({
  initial: { _tag: "idle", filter: "", count: 0 },
  on: {
    setFilter: {
      from: ["idle", "loading", "ready"],
      // @ts-expect-error `req` only exists on `loading`, not on `idle` or `ready`
      handle: () => ({ req: 2 }),
    },
  },
  states: {
    idle: { to: ["loading"] },
    loading: { to: ["ready", "idle"] },
    ready: { to: ["loading", "done"] },
    done: { to: [] },
  },
})

machine<{ state: DagState; event: DagEvent }>()({
  initial: { _tag: "idle", filter: "", count: 0 },
  on: {
    setFilter: {
      from: ["idle", "loading", "ready"],
      // @ts-expect-error cannot transition to `ready` because `idle` does not list `ready` in `to`
      handle: () => ({ _tag: "ready", filter: "", count: 0, ok: true }),
    },
  },
  states: {
    idle: { to: ["loading"] },
    loading: { to: ["ready", "idle"] },
    ready: { to: ["loading", "done"] },
    done: { to: [] },
  },
})

// 10. `always` expands narrowed return types soundly through `ExpandAlways`.
type AutoState =
  | { readonly _tag: "a" }
  | { readonly _tag: "b"; readonly skip: boolean }
  | { readonly _tag: "c" }
  | { readonly _tag: "d" }
const autoMachine = machine<{ state: AutoState; event: { readonly _tag: "go" } }>()({
  initial: { _tag: "a" },
  states: {
    a: { to: ["b"], on: { go: () => ({ _tag: "b", skip: true }) } },
    b: {
      to: ["c"],
      always: (s) => (s.skip ? { _tag: "c" } : undefined),
    },
    c: { to: ["d"] },
    d: { to: [] },
  },
})
const autoStep = autoMachine.transition({ _tag: "a" }, "go")
if (autoStep._tag === "entered" || autoStep._tag === "stayed") {
  // `a -> b` and `b` has `always` to `c`, so `a | b | c` (and NOT `d`!).
  expectTypeOf(autoStep.state).toEqualTypeOf<Variant<AutoState, "a" | "b" | "c">>()
}

// 11. Top-level scoped `invoke` (single & `items` fan-out), `run` (plain & `each`), `after` (`at` & `each`),
//     and state-/item-dependent `verify` `invokes` callbacks.
type FanState =
  | { readonly _tag: "idle" }
  | { readonly _tag: "running"; readonly tripId: string; readonly tasks: ReadonlyArray<string> }
  | { readonly _tag: "done" }
type FanEvent = { readonly _tag: "start"; readonly tripId: string } | { readonly _tag: "stop" }

const fanMachine = machine<{
  state: FanState
  event: FanEvent
  deps: { readonly work: (id: string) => Promise<number> }
}>()({
  initial: { _tag: "idle" },
  invoke: {
    head: (task) =>
      task({
        from: ["running"],
        run: (s, { deps }) => deps.work(s.tripId),
        done: (s, n) => {
          expectTypeOf(s).toEqualTypeOf<Variant<FanState, "running">>()
          expectTypeOf(n).toEqualTypeOf<number>()
          return { _tag: "done" }
        },
        fail: () => ({ _tag: "done" }),
      }),
    batch: (task) =>
      task({
        from: ["running"],
        items: (s) => s.tasks,
        key: (id) => id,
        run: (id, s, { deps }) => {
          expectTypeOf(id).toEqualTypeOf<string>()
          expectTypeOf(s).toEqualTypeOf<Variant<FanState, "running">>()
          return deps.work(id)
        },
        done: (s, n, id) => {
          expectTypeOf(n).toEqualTypeOf<number>()
          expectTypeOf(id).toEqualTypeOf<string>()
          return { tasks: s.tasks.filter((t) => t !== id) }
        },
        fail: (s, _, id) => ({ tasks: s.tasks.filter((t) => t !== id) }),
      }),
  },
  run: {
    single: {
      from: ["running"],
      key: (s) => s.tripId,
      when: (s) => s.tasks.length > 0,
      start: (s) => {
        expectTypeOf(s).toEqualTypeOf<Variant<FanState, "running">>()
      },
    },
    perTask: (each) =>
      each({
        from: ["running"],
        items: (s) => s.tasks,
        key: (id) => id,
        start: (id, s) => {
          expectTypeOf(id).toEqualTypeOf<string>()
          expectTypeOf(s).toEqualTypeOf<Variant<FanState, "running">>()
        },
      }),
  },
  after: {
    deadline: {
      from: ["running"],
      at: () => 60_000,
      to: () => ({ _tag: "done" }),
    },
    perItem: (each) =>
      each({
        from: ["running"],
        items: (s) => s.tasks,
        key: (id) => id,
        ms: 500,
        to: (s, id) => {
          expectTypeOf(id).toEqualTypeOf<string>()
          return { tasks: s.tasks.filter((t) => t !== id) }
        },
      }),
  },
  states: {
    idle: {
      to: ["running"],
      on: { start: (_, { tripId }) => ({ _tag: "running", tripId, tasks: ["t1"] }) },
    },
    running: { to: ["done"], detached: true },
    done: { to: [] },
  },
})

expectTypeOf<InvokesOf<typeof fanMachine>>().toEqualTypeOf<{
  readonly head: number
  readonly batch: number
}>()

verify(fanMachine, {
  events: [{ _tag: "start", tripId: "x" }],
  invokes: {
    head: (state) => {
      expectTypeOf(state).toEqualTypeOf<Variant<FanState, "running">>()
      return { done: [1] }
    },
    batch: (state, item) => {
      expectTypeOf(state).toEqualTypeOf<Variant<FanState, "running">>()
      expectTypeOf(item).toEqualTypeOf<string>()
      return { done: [2] }
    },
  },
  eventually: {
    finishes: (s) => s._tag === "done",
  },
})
