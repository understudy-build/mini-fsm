import { expect, test } from "vitest"

import { machine } from "../../src/index.ts"
import { replay, verify } from "../../src/verify.ts"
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
        on: { pay: (state) => (state.items === 0 ? undefined : { _tag: "pending", paid: false }) },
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
          confirm: (state, event) => (event.token === state.token ? "done" : undefined),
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

test("`transitions` catches violations on ignored, refused, and back-edge steps, including at depth limit", () => {
  type Door = { readonly _tag: "closed"; readonly locked: boolean } | { readonly _tag: "open" }
  type DoorEvent =
    | { readonly _tag: "push" }
    | { readonly _tag: "lock" }
    | { readonly _tag: "close" }
  const door = machine<{
    state: Door
    event: DoorEvent
    output: { readonly _tag: "warn" }
  }>()({
    initial: { _tag: "closed", locked: true },
    states: {
      closed: {
        to: ["open"],
        on: {
          push: (state, _, emit) => {
            if (state.locked) {
              emit("warn")
              return
            }
            return "open"
          },
          lock: (state) => ({ ...state, locked: !state.locked }),
        },
      },
      open: {
        to: ["closed"],
        on: { close: () => ({ _tag: "closed", locked: true }) },
      },
    },
  })

  // Refused step violation carries `report.step` with outputs.
  const refusedReport = verify(door, {
    events: ["push", "lock", "close"],
    transitions: {
      "never refuse with warn": ({ step }) => !(step._tag === "refused" && step.outputs.length > 0),
    },
  })
  expect(refusedReport).toMatchObject({
    _tag: "broken",
    invariant: "never refuse with warn",
    step: { _tag: "refused", outputs: [{ _tag: "warn" }] },
  })

  // Ignored step violation.
  const ignoredReport = verify(door, {
    events: ["close"],
    transitions: {
      "no ignored close in closed": ({ prev, trigger, step }) =>
        !(
          prev._tag === "closed" &&
          trigger._tag === "event" &&
          trigger.event._tag === "close" &&
          step._tag === "ignored"
        ),
    },
  })
  expect(ignoredReport).toMatchObject({
    _tag: "broken",
    invariant: "no ignored close in closed",
    step: { _tag: "ignored" },
  })

  // Back-edge out of a state at `level === depth`: `open` is at depth 2 (`closed(locked) -> closed(unlocked) -> open`),
  // and its only outgoing edge (`close`) returns to `closed(locked)` (already seen).
  // Without checking frontier states at `level === depth`, depth: 2 would falsely report `verified`.
  const depthEdgeReport = verify(door, {
    events: ["lock", "push", "close"],
    depth: 2,
    transitions: {
      "forbid closing": ({ prev, trigger, step }) =>
        !(
          prev._tag === "open" &&
          trigger._tag === "event" &&
          trigger.event._tag === "close" &&
          step._tag === "entered"
        ),
    },
  })
  expect(depthEdgeReport).toMatchObject({
    _tag: "broken",
    invariant: "forbid closing",
    step: { _tag: "entered", state: { _tag: "closed", locked: true } },
  })
})

test("`transitions` omits synthetic `after` triggers for states without an active timer", () => {
  type StepState = { readonly _tag: "a"; readonly timed: boolean } | { readonly _tag: "b" }
  const seenTriggers: Array<string> = []
  const m = machine<{ state: StepState; event: { readonly _tag: "toggle" } }>()({
    initial: { _tag: "a", timed: false },
    states: {
      a: {
        to: ["b"],
        on: { toggle: (s) => ({ ...s, timed: !s.timed }) },
        after: {
          ms: (s) => (s.timed ? 100 : Infinity),
          to: () => ({ _tag: "b" }),
        },
      },
      b: { to: [] },
    },
  })

  const report = verify(m, {
    events: ["toggle"],
    transitions: {
      record: ({ prev, trigger }) => {
        if (trigger._tag === "after") {
          seenTriggers.push(`${prev._tag}:${prev._tag === "a" ? String(prev.timed) : ""}`)
        }
        return true
      },
    },
  })

  expect(report).toEqual({ _tag: "verified", states: 3 })
  // Only `a(timed: true)` has an active timer; `a(timed: false)` (`Infinity`) and `b` (no `after`) do not emit `after`.
  expect(seenTriggers).toEqual(["a:true"])
})

test("`canonicalKey` distinguishes rich JS values, ignores Set/Map insertion order, and rejects cycles", () => {
  type Rich =
    | { readonly _tag: "start" }
    | { readonly _tag: "box"; readonly value: unknown; readonly bad?: boolean }
    | { readonly _tag: "end" }
  type RichEvent =
    | { readonly _tag: "first" }
    | { readonly _tag: "second" }
    | { readonly _tag: "boom" }

  const makePair = (a: unknown, b: unknown) =>
    machine<{ state: Rich; event: RichEvent }>()({
      initial: { _tag: "start" },
      states: {
        start: {
          to: ["box"],
          on: {
            first: () => ({ _tag: "box", value: a }),
            second: () => ({ _tag: "box", value: b }),
          },
        },
        box: {
          to: ["end"],
          on: {
            boom: (s) =>
              Object.is(s.value, b) ? { _tag: "box", value: b, bad: true } : { _tag: "end" },
          },
        },
        end: { to: [] },
      },
    })

  // Every formerly JSON-colliding pair must be distinguished so `boom` from the second branch triggers the invariant.
  const sparse: Array<unknown> = []
  sparse.length = 1
  const pairs: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["Set", new Set(["a"]), new Set(["b"])],
    ["Map", new Map([["a", 1]]), new Map([["a", 2]])],
    ["Error message", new Error("a"), new Error("b")],
    [
      "Error cause vs sentinel",
      new Error("e"),
      Object.assign(new Error("e"), { cause: "$noCause" }),
    ],
    [
      "AggregateError.errors",
      new AggregateError([new Error("a")], "agg"),
      new AggregateError([new Error("b")], "agg"),
    ],
    ["RegExp", /foo/g, /foo/i],
    ["Date", new Date(1000), new Date(2000)],
    ["bigint", 1n, 2n],
    ["URL vs string", new URL("https://example.com/"), "https://example.com/"],
    [
      "self-returning toJSON",
      {
        x: 1,
        toJSON() {
          return this
        },
      },
      {
        x: 2,
        toJSON() {
          return this
        },
      },
    ],
    ["sparse Array(1) vs []", sparse, []],
    ["Set([undefined]) vs Set([null])", new Set([undefined]), new Set([null])],
    ["present undefined vs absent", { a: undefined }, {}],
    ["signed zero", -0, 0],
    ["RegExp cursor", /x/g, Object.assign(/x/g, { lastIndex: 1 })],
    ["byte ranges", Uint8Array.of(42).buffer, Uint8Array.of(43).buffer],
    ["typed arrays", Uint8Array.of(1), Int8Array.of(1)],
    ["fields omitted from toJSON", { n: 1, toJSON: () => 0 }, { n: 2, toJSON: () => 0 }],
    ["NaN vs null", Number.NaN, null],
    ["Infinity vs -Infinity", Infinity, -Infinity],
  ]

  for (const [label, a, b] of pairs) {
    const report = verify(makePair(a, b), {
      events: ["first", "second", "boom"],
      invariants: {
        [`distinguishes ${label}`]: (s) => !(s._tag === "box" && s.bad),
      },
    })
    expect([label, report._tag]).toEqual([label, "broken"])
  }

  // Order-independent Set of objects and Map with object keys deduplicate to a single state.
  const objA = { id: 1 }
  const objB = { id: 2 }
  type CollState = { readonly _tag: "idle" } | { readonly _tag: "held"; readonly data: unknown }
  const setOrderMachine = machine<{
    state: CollState
    event: { readonly _tag: "a" } | { readonly _tag: "b" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: {
        to: ["held"],
        on: {
          a: () => ({ _tag: "held", data: new Set([objA, objB]) }),
          b: () => ({ _tag: "held", data: new Set([{ id: 2 }, { id: 1 }]) }),
        },
      },
      held: { to: [] },
    },
  })
  expect(verify(setOrderMachine, { events: ["a", "b"] })).toEqual({ _tag: "verified", states: 2 })

  const mapOrderMachine = machine<{
    state: CollState
    event: { readonly _tag: "a" } | { readonly _tag: "b" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: {
        to: ["held"],
        on: {
          a: () => ({
            _tag: "held",
            data: new Map([
              [objA, "x"],
              [objB, "y"],
            ]),
          }),
          b: () => ({
            _tag: "held",
            data: new Map([
              [{ id: 2 }, "y"],
              [{ id: 1 }, "x"],
            ]),
          }),
        },
      },
      held: { to: [] },
    },
  })
  expect(verify(mapOrderMachine, { events: ["a", "b"] })).toEqual({ _tag: "verified", states: 2 })

  // Circular references produce a broken report with guidance.
  const cyclic: { _tag: "loop"; self?: unknown } = { _tag: "loop" }
  cyclic.self = cyclic
  const cyclicMachine = machine<{ state: typeof cyclic; event: { readonly _tag: "noop" } }>()({
    initial: cyclic,
    states: { loop: { to: [] } },
  })
  expect(verify(cyclicMachine, { events: [] })).toMatchObject({
    _tag: "broken",
    error: expect.any(TypeError),
    trace: [],
  })
})

test("`goal` verifies when every reachable state has a path to a goal state (including via cross-edges and final frontier back-edges)", () => {
  type Flow =
    | { readonly _tag: "a" }
    | { readonly _tag: "b" }
    | { readonly _tag: "c" }
    | { readonly _tag: "d" }
  type FlowEvent = { readonly _tag: "go" } | { readonly _tag: "alt" } | { readonly _tag: "back" }

  // a -> b -> c (goal); a -> d -> b (cross-edge to already-seen b, reaching c).
  const m = machine<{ state: Flow; event: FlowEvent }>()({
    initial: "a",
    states: {
      a: { to: ["b", "d"], on: { go: "b", alt: "d" } },
      b: { to: "c", on: { go: "c" } },
      d: { to: "b", on: { back: "b" } },
      c: {},
    },
  })

  expect(verify(m, { events: ["go", "alt", "back"], goal: (s) => s._tag === "c" })).toEqual({
    _tag: "verified",
    states: 4,
  })

  // Depth 2 reaches `d` at depth 1 and `c` at depth 2; check frontier back-edge at exact depth 1 from `d`:
  type Cycle = { readonly _tag: "start" } | { readonly _tag: "mid" } | { readonly _tag: "end" }
  const backEdgeMachine = machine<{
    state: Cycle
    event: { readonly _tag: "next" } | { readonly _tag: "finish" } | { readonly _tag: "return" }
  }>()({
    initial: "start",
    states: {
      start: { to: ["mid", "end"], on: { next: "mid", finish: "end" } },
      mid: { to: "start", on: { return: "start" } },
      end: {},
    },
  })
  // At `depth: 1`, `mid` and `end` are on the final frontier; `mid`'s back-edge to `start` lets it reach `end`.
  expect(
    verify(backEdgeMachine, {
      events: ["next", "finish", "return"],
      from: "start",
      depth: 1,
      goal: (s) => s._tag === "end",
    }),
  ).toEqual({
    _tag: "verified",
    states: 3,
  })
})

test("`goal` reports `stranded` with shortest traces for trap states, livelock cycles, and unreachable goals", () => {
  // 1. Non-goal final state and livelock cycle (all tags reached, none stuck, yet stranded from goal).
  type Pay =
    | { readonly _tag: "idle" }
    | { readonly _tag: "paid" }
    | { readonly _tag: "retrying" }
    | { readonly _tag: "backoff" }
    | { readonly _tag: "abandoned" }
  type PayEvent =
    | { readonly _tag: "pay" }
    | { readonly _tag: "fail" }
    | { readonly _tag: "tick" }
    | { readonly _tag: "abandon" }

  const m = machine<{ state: Pay; event: PayEvent }>()({
    initial: "idle",
    states: {
      idle: {
        to: ["paid", "retrying", "abandoned"],
        on: { pay: "paid", fail: "retrying", abandon: "abandoned" },
      },
      paid: {},
      retrying: { to: "backoff", on: { tick: "backoff" } },
      backoff: { to: "retrying", on: { tick: "retrying" } },
      abandoned: {},
    },
  })

  const report = verify(m, {
    events: ["pay", "fail", "tick", "abandon"],
    goal: (s) => s._tag === "paid",
  })

  expect(report).toEqual({
    _tag: "stranded",
    states: 5,
    initial: { _tag: "idle" },
    stranded: [
      {
        state: { _tag: "retrying" },
        trace: [
          { trigger: { _tag: "event", event: { _tag: "fail" } }, state: { _tag: "retrying" } },
        ],
      },
      {
        state: { _tag: "abandoned" },
        trace: [
          { trigger: { _tag: "event", event: { _tag: "abandon" } }, state: { _tag: "abandoned" } },
        ],
      },
      {
        state: { _tag: "backoff" },
        trace: [
          { trigger: { _tag: "event", event: { _tag: "fail" } }, state: { _tag: "retrying" } },
          { trigger: { _tag: "event", event: { _tag: "tick" } }, state: { _tag: "backoff" } },
        ],
      },
    ],
  })

  // 2. Missing sample events report `incomplete` before `stranded`, so incomplete exploration does
  //    not masquerade as a liveness bug.
  expect(
    verify(m, {
      events: [],
      goal: (s) => s._tag === "paid",
    }),
  ).toEqual({
    _tag: "incomplete",
    states: 1,
    unreached: ["paid", "retrying", "backoff", "abandoned"],
    stuck: ["idle"],
  })

  expect(
    verify(m, {
      events: ["fail", "tick"],
      goal: (s) => s._tag === "paid",
    }),
  ).toEqual({
    _tag: "incomplete",
    states: 3,
    unreached: ["paid", "abandoned"],
    stuck: [],
  })

  // 3. When all tags are reached and none are stuck, an unreachable goal reports `initial` stranded.
  type LoopOnly = { readonly _tag: "a"; readonly ok: boolean } | { readonly _tag: "b" }
  const noGoalMachine = machine<{ state: LoopOnly; event: { readonly _tag: "step" } }>()({
    initial: { _tag: "a", ok: false },
    states: {
      a: { to: "b", on: { step: "b" } },
      b: { to: "a", on: { step: () => ({ _tag: "a", ok: false }) } },
    },
  })
  expect(
    verify(noGoalMachine, {
      events: ["step"],
      goal: (s) => s._tag === "a" && s.ok,
    }),
  ).toMatchObject({
    _tag: "stranded",
    states: 2,
    initial: { _tag: "a", ok: false },
    stranded: [
      { state: { _tag: "a", ok: false }, trace: [] },
      { state: { _tag: "b" }, trace: [{ state: { _tag: "b" } }] },
    ],
  })

  // 4. With `from`, earlier states are naturally unreached, so `goal` still reports `stranded`
  //    (unless a state reachable from `from` is `stuck`).
  expect(
    verify(m, {
      from: "retrying",
      events: ["tick"],
      goal: (s) => s._tag === "paid",
    }),
  ).toEqual({
    _tag: "stranded",
    states: 2,
    initial: { _tag: "retrying" },
    stranded: [
      { state: { _tag: "retrying" }, trace: [] },
      {
        state: { _tag: "backoff" },
        trace: [
          { trigger: { _tag: "event", event: { _tag: "tick" } }, state: { _tag: "backoff" } },
        ],
      },
    ],
  })

  expect(
    verify(m, {
      from: "retrying",
      events: [],
      goal: (s) => s._tag === "paid",
    }),
  ).toEqual({
    _tag: "incomplete",
    states: 1,
    unreached: ["idle", "paid", "backoff", "abandoned"],
    stuck: ["retrying"],
  })

  // 5. `partial` and `broken` take precedence over `stranded`.
  expect(
    verify(m, {
      events: ["pay", "fail", "tick", "abandon"],
      depth: 1,
      goal: (s) => s._tag === "paid",
    }),
  ).toEqual({ _tag: "partial", states: 4, reason: "depth", limit: 1 })

  expect(
    verify(m, {
      events: ["pay", "fail", "tick", "abandon"],
      invariants: { "no backoff": (s) => s._tag !== "backoff" },
      goal: (s) => s._tag === "paid",
    }),
  ).toMatchObject({ _tag: "broken", invariant: "no backoff" })
})

test("rejects opaque states unless the caller supplies a key", () => {
  const m = machine<{ state: { _tag: "open"; owner: symbol }; event: { _tag: "close" } }>()({
    initial: { _tag: "open", owner: Symbol("manager") },
    states: { open: { to: [] } },
  })
  expect(verify(m, { events: [] })).toMatchObject({
    _tag: "broken",
    invariant: expect.stringMatching(/symbol.*key/),
    error: expect.any(TypeError),
  })
  expect(verify(m, { events: [], key: ({ owner }) => String(owner) })).toEqual({
    _tag: "verified",
    states: 1,
  })
})

test("custom keys cannot merge tags or hide a bad result on an already visited key", () => {
  const report = verify(buggy, {
    events,
    key: () => "",
    invariants: { "no retries": (state) => !("attempt" in state) || state.attempt === 1 },
  })
  expect(report).toMatchObject({ _tag: "broken", invariant: "no retries" })
  expect(report._tag === "broken" && report.trace.map(({ state }) => state)).toEqual([
    { _tag: "running", attempt: 1 },
    { _tag: "failed", attempt: 1 },
    { _tag: "running", attempt: 2 },
  ])
})

test("rejects invalid search limits instead of reporting a vacuous success", () => {
  for (const depth of [-1, Number.NaN, 0.1]) {
    expect(() => verify(fixed, { events, depth })).toThrow(/depth/)
  }
  for (const maxStates of [0, Number.NaN, 0.1]) {
    expect(() => verify(fixed, { events, maxStates })).toThrow(/maxStates/)
  }
})

test("expands each reachable state once, including the final frontier", () => {
  const expanded: Array<Job> = []
  expect(
    verify(fixed, {
      events: (state) => {
        expanded.push(state)
        return events
      },
      depth: 7,
    }),
  ).toEqual({ _tag: "verified", states: 8 })
  expect(expanded).toHaveLength(8)
  expect(expanded.at(-1)).toEqual({ _tag: "dead" })
})

test("long counterexamples keep the first and last step", () => {
  const attempts = 10_000
  const report = verify(
    job(() => false),
    {
      events,
      depth: Infinity,
      maxStates: 2 * attempts + 1,
      invariants: { "stop on time": (s) => !("attempt" in s) || s.attempt <= attempts },
    },
  )
  expect(report._tag).toBe("broken")
  if (report._tag !== "broken") return
  expect(report.trace).toHaveLength(2 * attempts + 1)
  expect(report.trace[0]?.step).toEqual({
    _tag: "entered",
    state: { _tag: "running", attempt: 1 },
    outputs: [],
  })
  expect(report.trace.at(-1)?.state).toEqual({ _tag: "running", attempt: attempts + 1 })
})

test("a domain event can own every field used by a recorded step", () => {
  type Move = {
    _tag: "move"
    trigger: string
    step: number
    prev: number
    state: number
  }
  const m = machine<{ state: { _tag: "open"; position: number }; event: Move }>()({
    initial: { _tag: "open", position: 0 },
    states: {
      open: {
        to: [],
        on: {
          move: (s, e) => ({ ...s, position: s.position + e.step }),
        },
      },
    },
  })
  expect(replay(m, [])).toEqual({ _tag: "replayed", state: m.initial, records: [], outputs: [] })
  expect(
    replay(m, [{ _tag: "move", trigger: "scroll", step: 5, prev: 1, state: 3 }]),
  ).toMatchObject({
    _tag: "replayed",
    state: { _tag: "open", position: 5 },
  })
})

test("a refused step can emit in the middle of a replay, and ignored events stay in its log", () => {
  type Status = { _tag: "idle" } | { _tag: "running" }
  const m = machine<{
    state: Status
    event: { _tag: "start" } | { _tag: "stop" }
    output: { _tag: "busy" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: { to: ["running"], on: { start: () => ({ _tag: "running" }) } },
      running: {
        to: ["idle"],
        on: {
          start: (s, _, emit) => {
            emit({ _tag: "busy" })
            return undefined
          },
          stop: () => ({ _tag: "idle" }),
        },
      },
    },
  })
  const result = replay(m, ["stop", "start", "start", "stop"])
  expect(result).toMatchObject({ _tag: "replayed", state: m.initial, outputs: [{ _tag: "busy" }] })
  if (result._tag !== "replayed") return
  expect(result.records.map(({ step }) => step._tag)).toEqual([
    "ignored",
    "entered",
    "refused",
    "entered",
  ])
  expect(replay(m, result.records)).toEqual(result)
})

type Reading = { _tag: "scanning"; page: number } | { _tag: "complete" }
type ReadEvent = { _tag: "next" } | { _tag: "submit" } | { _tag: "reset" }
const scanner = machine<{ state: Reading; event: ReadEvent }>()({
  initial: { _tag: "scanning", page: 0 },
  states: {
    scanning: {
      to: ["complete"],
      on: {
        next: (s) => ({ ...s, page: s.page === 2 ? 1 : s.page + 1 }),
        submit: (s) => (s.page === 0 ? { _tag: "complete" } : undefined),
        reset: (s) => ({ ...s, page: 0 }),
      },
    },
    complete: { to: [] },
  },
})

test("A trapped same-tag cycle is stuck even when another instance of that tag can leave", () => {
  expect(verify(scanner, { events: ["next", "submit"] })).toEqual({
    _tag: "incomplete",
    states: 4,
    unreached: [],
    stuck: ["scanning"],
  })
})

test("Every state needs a path to the goal, including states reached after the first success", () => {
  const eventually = { finish: (s: Reading) => s._tag === "complete" }
  const broken = verify(scanner, { events: ["submit", "next"], eventually })
  expect(broken).toMatchObject({ _tag: "broken", invariant: "finish" })
  if (broken._tag !== "broken") return
  expect(broken.trace).toHaveLength(1)
  expect(replay(scanner, broken)).toMatchObject({
    _tag: "replayed",
    state: { _tag: "scanning", page: 1 },
  })
  // A back edge to the already discovered start restores a path, even if next can loop forever.
  expect(verify(scanner, { events: ["next", "submit", "reset"], eventually })).toEqual({
    _tag: "verified",
    states: 4,
  })
})

test("An incomplete search cannot disprove reachability and a final state still needs to satisfy the goal", () => {
  const eventually = { scan: (s: Reading) => s._tag === "scanning" }
  const inputs = ["next", "submit", "reset"] as const
  expect(verify(scanner, { events: inputs, eventually, depth: 1 })).toMatchObject({
    _tag: "partial",
    reason: "depth",
  })
  expect(verify(scanner, { events: inputs, eventually, maxStates: 3 })).toMatchObject({
    _tag: "partial",
    reason: "maxStates",
  })
  expect(verify(scanner, { events: inputs, eventually })).toMatchObject({
    _tag: "broken",
    invariant: "scan",
    trace: [{ state: { _tag: "complete" } }],
  })
})

test("Multiple reachability goals return the shortest counterexample across goals", () => {
  expect(
    verify(scanner, {
      events: ["submit", "next"],
      eventually: {
        finish: (s) => s._tag === "complete",
        impossible: () => false,
      },
    }),
  ).toMatchObject({ _tag: "broken", invariant: "impossible", trace: [] })
})

test("A throwing transition reports the failed trigger separately from the replayable prefix", () => {
  const error = new Error("limit check failed")
  const m = job(() => {
    throw error
  })
  const report = verify(m, { events })
  expect(report).toMatchObject({
    _tag: "broken",
    error,
    trigger: { _tag: "event", event: { _tag: "retry" } },
  })
  if (report._tag !== "broken") return
  expect(replay(m, report)).toMatchObject({
    _tag: "replayed",
    state: { _tag: "failed", attempt: 1 },
  })
})

test("Work planning failures preserve the path to the invalid snapshot", () => {
  const m = machine<{ state: Reading; event: ReadEvent }>()({
    initial: { _tag: "scanning", page: 0 },
    states: {
      scanning: { to: ["complete"], on: { submit: () => ({ _tag: "complete" }) } },
      complete: { to: [] },
    },
    work: (s, { after }) => {
      if (s._tag === "complete") after("cleanup", { ms: -1, event: "reset" })
    },
  })
  const report = verify(m, { events: ["submit"] })
  expect(report).toMatchObject({
    _tag: "broken",
    error: expect.any(RangeError),
    trace: [{ state: { _tag: "complete" } }],
  })
  expect(report).not.toHaveProperty("trigger")
})

test("Throwing input generators and goals identify the offending state", () => {
  const error = new Error("no examples")
  const inputs = (s: Reading) => {
    if (s._tag === "complete") throw error
    return ["submit"] as const
  }
  for (const report of [
    verify(scanner, { events: inputs }),
    verify(scanner, { events: ["submit"], eventually: { ready: (s) => inputs(s).length > 0 } }),
  ])
    expect(report).toMatchObject({
      _tag: "broken",
      error,
      trace: [{ state: { _tag: "complete" } }],
    })
})

test.each([
  { error: new Error(), invariant: "Error" },
  { error: "", invariant: "Exploration failed" },
])("A failure without a message identifies itself as $invariant", ({ error, invariant }) => {
  const report = verify(scanner, {
    events: () => {
      throw error
    },
  })
  expect(report).toMatchObject({ _tag: "broken", invariant, error, trace: [] })
})

test("Replay rows with undefined expectations behave like omitted fields", () => {
  expect(
    replay(scanner, [
      {
        trigger: { _tag: "event", event: { _tag: "next" } },
        prev: undefined,
        state: undefined,
        step: undefined,
      },
    ]),
  ).toMatchObject({ _tag: "replayed", state: { _tag: "scanning", page: 1 } })
})
