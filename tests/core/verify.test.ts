import { expect, test } from "vitest"

import { machine } from "../../src/index.ts"
import { verify } from "../../src/verify.ts"
import { searchMachine } from "../search.ts"

type Job =
  | { readonly _tag: "queued" }
  | { readonly _tag: "running"; readonly attempt: number }
  | { readonly _tag: "failed"; readonly attempt: number }
  | { readonly _tag: "dead" }
type JobEvent = { readonly _tag: "start" } | { readonly _tag: "fail" } | { readonly _tag: "retry" }

const job = (limit: (attempt: number) => boolean) =>
  machine<{ state: Job; event: JobEvent }>()({
    initial: { _tag: "queued" },
    states: {
      queued: { to: ["running"], on: { start: () => ({ _tag: "running", attempt: 1 }) } },
      running: {
        to: ["failed"],
        on: { fail: (state) => ({ _tag: "failed", attempt: state.attempt }) },
      },
      failed: {
        to: ["running", "dead"],
        on: {
          retry: (state) =>
            limit(state.attempt)
              ? { _tag: "dead" }
              : { _tag: "running", attempt: state.attempt + 1 },
        },
      },
      dead: { to: [] },
    },
  })

// `>` lets a fourth attempt run; `>=` stops at three.
const buggy = job((attempt) => attempt > 3)
const fixed = job((attempt) => attempt >= 3)

const events: ReadonlyArray<JobEvent> = [{ _tag: "start" }, { _tag: "fail" }, { _tag: "retry" }]
const invariants = {
  "at most 3 attempts": (state: Job) => !("attempt" in state) || state.attempt <= 3,
}

test("finds the shortest trace that breaks an invariant", () => {
  const report = verify(buggy, { events, invariants })

  expect(report).toMatchObject({ _tag: "broken", invariant: "at most 3 attempts" })
  expect(
    report._tag === "broken" &&
      report.trace.map((step) =>
        step.trigger._tag === "event" ? step.trigger.event._tag : step.trigger._tag,
      ),
  ).toEqual(["start", "fail", "retry", "fail", "retry", "fail", "retry"])
})

test("verifies a machine once every state is reached, none is stuck, and every invariant holds", () => {
  // Inline, as in the README: the event literals must type against the machine's events.
  const report = verify(fixed, {
    events: [{ _tag: "start" }, { _tag: "fail" }, { _tag: "retry" }],
    invariants: { "at most 3 attempts": (state) => !("attempt" in state) || state.attempt <= 3 },
  })

  expect(report).toEqual({
    _tag: "verified",
    states: 8,
  })
})

test("a search that runs out of states exactly at depth or maxStates still verifies", () => {
  // The last state, `dead`, is seven events deep and there are 8 reachable states in total.
  expect(verify(fixed, { events, invariants, depth: 7, maxStates: 8 })).toEqual({
    _tag: "verified",
    states: 8,
  })
})

test("a search cut off by depth is partial, not verified", () => {
  // The broken trace is seven events long.
  expect(verify(buggy, { events, invariants, depth: 6 })).toEqual({
    _tag: "partial",
    states: 7,
    reason: "depth",
    limit: 6,
  })
})

test("a search cut off by maxStates is partial with reason maxStates", () => {
  type Counter = { readonly _tag: "counting"; readonly n: number }
  const counter = machine<{ state: Counter; event: { readonly _tag: "inc" } }>()({
    initial: { _tag: "counting", n: 0 },
    states: {
      counting: { to: [], on: { inc: (state) => ({ ...state, n: state.n + 1 }) } },
    },
  })

  expect(verify(counter, { events: [{ _tag: "inc" }], depth: 100, maxStates: 5 })).toEqual({
    _tag: "partial",
    states: 5,
    reason: "maxStates",
    limit: 5,
  })
})

test("reports incomplete when sample events leave states unreached or stuck", () => {
  expect(verify(searchMachine, { events: [{ _tag: "resolve", items: [] }] })).toEqual({
    _tag: "incomplete",
    states: 1,
    unreached: ["loading", "success", "failure"],
    stuck: ["idle"],
  })
})

test("reports incomplete for a state that lists a way out but no sample event takes", () => {
  type Order = { _tag: "cart" } | { _tag: "pending" } | { _tag: "done" }
  const order = machine<{ state: Order; event: { _tag: "pay" } | { _tag: "confirm" } }>()({
    initial: { _tag: "cart" },
    states: {
      cart: { to: ["pending"], on: { pay: () => ({ _tag: "pending" }) } },
      // Forgot `on: { confirm }`: nothing moves the order on.
      pending: { to: ["done"] },
      done: { to: [] },
    },
  })

  expect(verify(order, { events: [{ _tag: "pay" }, { _tag: "confirm" }] })).toEqual({
    _tag: "incomplete",
    states: 2,
    unreached: ["done"],
    stuck: ["pending"],
  })
})

test("supports `from` to verify starting from a non-initial state", () => {
  type Order =
    | { _tag: "cart"; items: number }
    | { _tag: "pending"; paid: boolean }
    | { _tag: "done" }
  const order = machine<{ state: Order; event: { _tag: "pay" } | { _tag: "confirm" } }>()({
    initial: { _tag: "cart", items: 0 },
    states: {
      // The guard says no to `pay` while the cart is empty, and the sample adds nothing.
      cart: {
        to: ["pending"],
        on: { pay: (state) => (state.items === 0 ? state : { _tag: "pending", paid: false }) },
      },
      // A new object with the same content is no change either.
      pending: { to: ["done"], on: { confirm: (state) => ({ ...state }) } },
      done: { to: [] },
    },
  })

  expect(order.transition(order.initial, { _tag: "pay" })._tag).toBe("refused")
  expect(verify(order, { events: [{ _tag: "pay" }, { _tag: "confirm" }] })).toEqual({
    _tag: "incomplete",
    states: 1,
    unreached: ["pending", "done"],
    stuck: ["cart"],
  })
  expect(
    verify(order, {
      from: { _tag: "pending", paid: false },
      events: [{ _tag: "pay" }, { _tag: "confirm" }],
    }),
  ).toEqual({
    _tag: "incomplete",
    states: 1,
    unreached: ["cart", "done"],
    stuck: ["pending"],
  })
})

test("supports state-dependent `events` function", () => {
  type Confirm =
    | { readonly _tag: "idle" }
    | { readonly _tag: "pending"; readonly token: string }
    | { readonly _tag: "done" }
  type ConfirmEvent =
    | { readonly _tag: "start" }
    | { readonly _tag: "confirm"; readonly token: string }
  const confirm = machine<{ state: Confirm; event: ConfirmEvent }>()({
    initial: { _tag: "idle" },
    states: {
      idle: { to: ["pending"], on: { start: () => ({ _tag: "pending", token: "tok-42" }) } },
      pending: {
        to: ["done"],
        on: {
          confirm: (state, event) => (event.token === state.token ? { _tag: "done" } : state),
        },
      },
      done: { to: [] },
    },
  })

  expect(
    verify(confirm, {
      events: (state) =>
        state._tag === "pending"
          ? [
              { _tag: "confirm", token: state.token },
              { _tag: "confirm", token: "wrong" },
            ]
          : [{ _tag: "start" }],
    }),
  ).toEqual({ _tag: "verified", states: 3 })
})

test("counts states equal up to key order once", () => {
  type Dial = { _tag: "off" } | { _tag: "on"; level: number }
  const dial = machine<{ state: Dial; event: { _tag: "turn" } | { _tag: "twist" } }>()({
    initial: { _tag: "off" },
    states: {
      off: {
        to: ["on"],
        on: { turn: () => ({ _tag: "on", level: 1 }), twist: () => ({ level: 1, _tag: "on" }) },
      },
      on: { to: ["off"], on: { turn: () => ({ _tag: "off" }) } },
    },
  })

  expect(verify(dial, { events: [{ _tag: "turn" }, { _tag: "twist" }] })).toEqual({
    _tag: "verified",
    states: 2,
  })
})
