import { afterEach, expect, test, vi } from "vitest"

import {
  actor,
  ActorStopped,
  IllegalTransition,
  machine,
  type OutputMeta,
  type StepRecord,
} from "../../src/index.ts"
import { searchMachine, type Event, type State } from "../search.ts"
import { fakeFetch } from "../utils.ts"

afterEach(() => {
  vi.unstubAllGlobals()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test("ignores an event the current state does not handle", () => {
  const search = actor(searchMachine)
  const seen: Array<State> = []
  search.subscribe((state) => seen.push(state))
  const before = search.get()

  search.send({ _tag: "resolve", items: ["a"] })

  expect(search.get()).toBe(before)
  expect(seen).toEqual([{ _tag: "idle" }])
})

test("runs no activity until someone subscribes", async () => {
  const requests = fakeFetch()
  const search = actor(searchMachine)

  search.send({ _tag: "search", query: "ts" })
  expect(requests).toHaveLength(0)

  search.subscribe(() => {})
  expect(requests.map((request) => request.url)).toEqual(["/search?q=ts"])

  requests[0]!.respond(["typescript"])
  await settle()
  expect(search.get()).toEqual({ _tag: "success", query: "ts", items: ["typescript"] })
})

test("a new search aborts the request in flight", async () => {
  const requests = fakeFetch()
  const search = actor(searchMachine)
  search.subscribe(() => {})

  search.send({ _tag: "search", query: "a" })
  search.send({ _tag: "search", query: "ab" })
  requests[1]!.respond(["abc"])
  await settle()

  expect(requests[0]!.signal.aborted).toBe(true)
  expect(search.get()).toEqual({ _tag: "success", query: "ab", items: ["abc"] })
})

test("drops a late send from a state the machine already left", async () => {
  const requests = fakeFetch({ honorAbort: false })
  const search = actor(searchMachine)
  search.subscribe(() => {})

  search.send({ _tag: "search", query: "a" })
  search.send({ _tag: "search", query: "ab" })
  requests[1]!.respond(["abc"])
  await settle()
  requests[0]!.respond(["stale"])
  await settle()

  expect(search.get()).toEqual({ _tag: "success", query: "ab", items: ["abc"] })
})

test("drops a second synchronous send from `run` once the first leaves the state", () => {
  type Flow = { _tag: "a" } | { _tag: "b" } | { _tag: "c" }
  type FlowEvent = { _tag: "goB" } | { _tag: "goC" } | { _tag: "goA" }
  const flow = machine<{ state: Flow; event: FlowEvent }>()({
    initial: { _tag: "a" },
    states: {
      a: { to: ["b"], on: { goB: () => ({ _tag: "b" }) } },
      b: {
        to: ["c"],
        on: { goC: () => ({ _tag: "c" }) },
        effect: (_, { send }) => {
          send({ _tag: "goC" })
          // Sent synchronously from `b` before `goC` runs: must drop once `goC` leaves `b`.
          send({ _tag: "goA" })
        },
      },
      c: { to: ["a"], on: { goA: () => ({ _tag: "a" }) } },
    },
  })
  const running = actor(flow)
  const seen: Array<string> = []
  running.subscribe((state) => seen.push(state._tag))

  running.send({ _tag: "goB" })

  expect(running.get()).toEqual({ _tag: "c" })
  expect(seen).toEqual(["a", "b", "c"])
})

test("the last unsubscribe aborts the running activity", () => {
  const requests = fakeFetch()
  const search = actor(searchMachine, { initial: { _tag: "loading", query: "ts" } })
  const stopFirst = search.subscribe(() => {})
  const stopSecond = search.subscribe(() => {})

  stopFirst()
  expect(requests[0]!.signal.aborted).toBe(false)
  stopSecond()
  expect(requests[0]!.signal.aborted).toBe(true)
})

test("a listener that unsubscribes as the machine enters a state leaves no activity running", async () => {
  const requests = fakeFetch()
  const search = actor(searchMachine)
  const stop = search.subscribe((state) => {
    if (state._tag === "loading") stop()
  })

  search.send({ _tag: "search", query: "ts" })
  expect(requests).toHaveLength(0)

  search.subscribe(() => {})
  expect(requests.map((request) => request.url)).toEqual(["/search?q=ts"])

  requests[0]!.respond(["typescript"])
  await settle()
  expect(search.get()).toEqual({ _tag: "success", query: "ts", items: ["typescript"] })
})

test("a listener that hands over to another one during a step starts one activity", () => {
  const requests = fakeFetch()
  const search = actor(searchMachine)
  const stop = search.subscribe((state) => {
    if (state._tag !== "loading") return
    stop()
    search.subscribe(() => {})
  })

  search.send({ _tag: "search", query: "ts" })

  expect(requests.map((request) => request.url)).toEqual(["/search?q=ts"])
  expect(requests[0]!.signal.aborted).toBe(false)
})

test("a send from inside `run` waits for the current step, so listeners see every state in order", () => {
  type Light = { _tag: "red" } | { _tag: "green" } | { _tag: "yellow" }
  const light = machine<{ state: Light; event: { _tag: "next" } }>()({
    initial: { _tag: "red" },
    states: {
      red: { to: ["green"], on: { next: () => ({ _tag: "green" }) } },
      // Passes straight through, like a guard state.
      green: {
        to: ["yellow"],
        on: { next: () => ({ _tag: "yellow" }) },
        effect: (_, { send }) => send({ _tag: "next" }),
      },
      yellow: { to: [] },
    },
  })
  const running = actor(light)
  const seen: Array<string> = []
  running.subscribe((state) => seen.push(state._tag))

  running.send({ _tag: "next" })

  expect(seen).toEqual(["red", "green", "yellow"])
})

test("a state stays in its tag without listing itself in `to`", () => {
  const requests = fakeFetch()
  const search = actor(searchMachine)
  search.subscribe(() => {})

  search.send({ _tag: "search", query: "a" })
  search.send({ _tag: "search", query: "ab" })

  expect(search.get()).toEqual({ _tag: "loading", query: "ab" })
  expect(requests).toHaveLength(2)
})

test("exposes the graph each state declared", () => {
  expect(searchMachine.graph).toEqual({
    idle: ["loading"],
    loading: ["success", "failure"],
    success: ["loading"],
    failure: ["loading"],
  })
})

test("throws when a handler the compiler cannot see leaves the graph", () => {
  type Door = { readonly _tag: "open" } | { readonly _tag: "closed" }
  const door = machine<{ state: Door; event: { readonly _tag: "push" } }>()({
    initial: { _tag: "open" },
    states: {
      // The cast stands in for JavaScript callers and `any` data.
      open: { to: [], on: { push: (() => ({ _tag: "closed" })) as never } },
      closed: { to: [] },
    },
  })

  expect(() => door.transition({ _tag: "open" }, { _tag: "push" })).toThrow(IllegalTransition)
  expect(() => door.transition({ _tag: "open" }, { _tag: "push" })).toThrow(
    expect.objectContaining({
      _tag: "IllegalTransition",
      name: "IllegalTransition",
      from: "open",
      to: "closed",
      trigger: "push",
      message: "open cannot move to closed on push",
    }),
  )
})

test("throws eagerly when `resetOn` names an event the state does not handle", () => {
  type Door = { _tag: "open" } | { _tag: "closed" }
  expect(() =>
    machine<{ state: Door; event: { _tag: "push" } }>()({
      initial: "open",
      states: {
        open: {
          to: "closed",
          effect: { start: () => {}, resetOn: ["push"] },
        },
        closed: {},
      },
    }),
  ).toThrow('State "open" lists "push" in `effect.resetOn`, but has no handler for it')

  expect(() =>
    machine<{ state: Door; event: { _tag: "push" } }>()({
      initial: "open",
      states: {
        open: {
          to: "closed",
          after: { ms: 100, to: "closed", resetOn: "push" },
        },
        closed: {},
      },
    }),
  ).toThrow('State "open" lists "push" in `after.resetOn`, but has no handler for it')

  expect(() =>
    machine<{ state: Door; event: { _tag: "push" } }>()({
      initial: "open",
      states: {
        open: {
          to: "closed",
          invoke: (task) =>
            task({ run: async () => {}, done: "closed", fail: "open", resetOn: "push" }),
        },
        closed: {},
      },
    }),
  ).toThrow('State "open" lists "push" in `invoke.resetOn`, but has no handler for it')
})

test("a state's own `on` overrides a top-level `on` handler", () => {
  type Mode = { _tag: "a"; n: number } | { _tag: "b"; n: number }
  const mode = machine<{ state: Mode; event: { _tag: "ping" } }>()({
    initial: { _tag: "a", n: 0 },
    on: { ping: { from: ["a", "b"], handle: () => ({ _tag: "a", n: 10 }) } },
    states: {
      a: { to: ["b"], on: { ping: (state) => ({ _tag: "b", n: state.n + 1 }) } },
      b: { to: ["a"] },
    },
  })

  expect(mode.transition({ _tag: "a", n: 0 }, { _tag: "ping" })).toEqual({
    _tag: "entered",
    state: { _tag: "b", n: 1 },
    outputs: [],
  })
  expect(mode.transition({ _tag: "b", n: 1 }, { _tag: "ping" })).toEqual({
    _tag: "entered",
    state: { _tag: "a", n: 10 },
    outputs: [],
  })
})

test("a same-tag update keeps the running activity", () => {
  type Upload = { _tag: "uploading"; pct: number } | { _tag: "done" }
  const started: Array<AbortSignal> = []
  const upload = machine<{ state: Upload; event: { _tag: "progress"; pct: number } }>()({
    initial: { _tag: "uploading", pct: 0 },
    states: {
      uploading: {
        to: ["done"],
        on: { progress: (state, event) => ({ ...state, pct: event.pct }) },
        effect: (_, { signal }) => {
          started.push(signal)
        },
      },
      done: { to: [] },
    },
  })
  const running = actor(upload)
  running.subscribe(() => {})

  running.send({ _tag: "progress", pct: 50 })

  expect(running.get()).toEqual({ _tag: "uploading", pct: 50 })
  expect(started.map((signal) => signal.aborted)).toEqual([false])
})

test("a failed request becomes the event `catch` returns", async () => {
  const requests = fakeFetch()
  const search = actor(searchMachine)
  search.subscribe(() => {})

  search.send({ _tag: "search", query: "ts" })
  requests[0]!.respond({ not: "a list" })
  await settle()

  expect(search.get()).toEqual({ _tag: "failure", query: "ts", error: "Error: Malformed response" })
})

test("`machine.effect` returns a Promise that settles once the activity finishes", async () => {
  const requests = fakeFetch()
  const sent: Array<Event> = []
  const controller = new AbortController()

  const done = searchMachine.effect(
    { _tag: "loading", query: "ts" },
    { send: (event) => sent.push(event), signal: controller.signal },
  )
  requests[0]!.respond(["typescript"])
  await done

  expect(sent).toEqual([{ _tag: "resolve", items: ["typescript"] }])
})

test("`machine.effect` rejects when the activity fails without `catch`", async () => {
  type Job = { _tag: "working" }
  const job = machine<{ state: Job; event: { _tag: "done" } }>()({
    initial: "working",
    states: {
      working: {
        effect: async () => {
          throw new Error("boom")
        },
      },
    },
  })

  await expect(
    job.effect({ _tag: "working" }, { send: () => {}, signal: new AbortController().signal }),
  ).rejects.toThrow("boom")
})

test("an activity that throws synchronously still leaves listeners on the current state", async () => {
  type Door = { _tag: "open" } | { _tag: "closed" }
  const door = machine<{ state: Door; event: { _tag: "push" } | { _tag: "jammed" } }>()({
    initial: "open",
    states: {
      open: { to: "closed", on: { push: "closed" } },
      closed: {
        effect: {
          start: () => {
            throw new Error("motor")
          },
          catch: () => "jammed",
        },
      },
    },
  })
  const running = actor(door)
  const seen: Array<string> = []
  running.subscribe((state) => seen.push(state._tag))

  running.send({ _tag: "push" })
  await settle()

  expect(running.get()).toEqual({ _tag: "closed" })
  expect(seen).toEqual(["open", "closed"])
})

test("a subscriber sees the initial state before its activity moves on", () => {
  type Boot = { _tag: "checking" } | { _tag: "ready" }
  const boot = machine<{ state: Boot; event: { _tag: "ok" } }>()({
    initial: { _tag: "checking" },
    states: {
      checking: {
        to: ["ready"],
        on: { ok: () => ({ _tag: "ready" }) },
        effect: (_, { send }) => send({ _tag: "ok" }),
      },
      ready: { to: [] },
    },
  })
  const seen: Array<string> = []

  actor(boot).subscribe((state) => seen.push(state._tag))

  expect(seen).toEqual(["checking", "ready"])
})

test("transition reports an event the state has no handler for", () => {
  expect(searchMachine.transition({ _tag: "idle" }, { _tag: "resolve", items: [] })).toEqual({
    _tag: "ignored",
  })
})

test("`onStep` observes ignored, refused, stayed, and entered steps", () => {
  const records: Array<StepRecord<State, Event>> = []
  const search = actor(searchMachine, { onStep: (record) => records.push(record) })

  search.send({ _tag: "resolve", items: [] })
  search.send({ _tag: "search", query: "ts" })
  search.send({ _tag: "resolve", items: ["a"] })

  expect(
    records.map((r) => [
      r.prev._tag,
      r.trigger._tag === "event" ? r.trigger.event._tag : r.trigger._tag,
      r.step._tag,
    ]),
  ).toEqual([
    ["idle", "resolve", "ignored"],
    ["idle", "search", "entered"],
    ["loading", "resolve", "entered"],
  ])
})

test("a listener that throws during an activity's send is reported, not turned into the activity's failure", async () => {
  type Upload =
    | { _tag: "uploading"; pct: number }
    | { _tag: "done" }
    | { _tag: "failed"; error: string }
  const upload = machine<{
    state: Upload
    event: { _tag: "progress"; pct: number } | { _tag: "fail"; error: string }
  }>()({
    initial: { _tag: "uploading", pct: 0 },
    states: {
      uploading: {
        to: ["done", "failed"],
        on: {
          progress: (state, event) => ({ ...state, pct: event.pct }),
          fail: (_, event) => ({ _tag: "failed", error: event.error }),
        },
        effect: {
          start: async (_, { send }) => {
            await Promise.resolve()
            send({ _tag: "progress", pct: 50 })
          },
          catch: (error) => ({ _tag: "fail", error: String(error) }),
        },
      },
      done: { to: [] },
      failed: { to: [] },
    },
  })
  const reported: Array<() => void> = []
  vi.stubGlobal("queueMicrotask", (task: () => void) => reported.push(task))
  const render = new Error("render")
  const running = actor(upload)

  running.subscribe((state) => {
    if (state._tag === "uploading" && state.pct === 50) throw render
  })
  await settle()

  expect(running.get()).toEqual({ _tag: "uploading", pct: 50 })
  expect(reported).toHaveLength(1)
  expect(reported[0]).toThrow(render)
})

test("can take an event that moves the machine or updates its state", () => {
  expect(searchMachine.can({ _tag: "idle" }, { _tag: "search", query: "ts" })).toBe(true)
  // Same tag, new value: a second search while one is loading.
  expect(searchMachine.can({ _tag: "loading", query: "t" }, { _tag: "search", query: "ts" })).toBe(
    true,
  )
})

test("cannot take an event the state ignores or a guard refuses", () => {
  type Door = { _tag: "closed"; locked: boolean } | { _tag: "open" }
  const door = machine<{ state: Door; event: { _tag: "push" } | { _tag: "lock" } }>()({
    initial: { _tag: "closed", locked: true },
    states: {
      closed: { to: "open", on: { push: (state) => (state.locked ? undefined : "open") } },
      open: {},
    },
  })

  expect(door.can({ _tag: "closed", locked: false }, { _tag: "lock" })).toBe(false)
  expect(door.can({ _tag: "closed", locked: true }, { _tag: "push" })).toBe(false)
  expect(door.can({ _tag: "closed", locked: false }, { _tag: "push" })).toBe(true)

  const running = actor(door)
  expect(running.can({ _tag: "push" })).toBe(false)
  expect(running.can({ _tag: "push" }, { _tag: "closed", locked: false })).toBe(true)
})

test("a guard returning `undefined` refuses, while returning `state` is an accepted step (restarting on `resetOn`)", () => {
  type Dial = { _tag: "on"; level: number }
  const dial = machine<{
    state: Dial
    event: { _tag: "turn"; level: number } | { _tag: "ping" }
  }>()({
    initial: { _tag: "on", level: 1 },
    states: {
      on: {
        on: {
          turn: (state, event) => (event.level > 3 ? undefined : { ...state, level: event.level }),
          ping: (state) => state,
        },
        effect: {
          start: () => {},
          resetOn: ["turn"],
        },
      },
    },
  })

  expect(dial.transition(dial.initial, { _tag: "turn", level: 5 })).toEqual({
    _tag: "refused",
    outputs: [],
  })
  expect(dial.transition(dial.initial, { _tag: "turn", level: 2 })).toEqual({
    _tag: "entered",
    state: { _tag: "on", level: 2 },
    outputs: [],
  })
  // Returning `state` itself is accepted (`stayed`), not refused.
  expect(dial.transition(dial.initial, "ping")).toEqual({
    _tag: "stayed",
    state: dial.initial,
    outputs: [],
  })
  expect(dial.can(dial.initial, "ping")).toBe(true)
})

test("`waitForStep` matches StepRecords (entered, stayed, refused, ignored, outputs) and never starts activities", async () => {
  type S = { readonly _tag: "idle"; readonly n: number } | { readonly _tag: "busy" }
  type E = { readonly _tag: "inc" } | { readonly _tag: "go" } | { readonly _tag: "noop" }
  type O = { readonly _tag: "ping"; readonly n: number }
  let activityStarts = 0

  const m = machine<{ state: S; event: E; output: O }>()({
    initial: { _tag: "idle", n: 0 },
    states: {
      idle: {
        to: "busy",
        on: {
          inc: (s, _, emit) => {
            emit({ _tag: "ping", n: s.n + 1 })
            return { _tag: "idle", n: s.n + 1 }
          },
          go: (s, _, emit) => {
            if (s.n === 0) {
              emit({ _tag: "ping", n: 0 })
              return
            }
            return "busy"
          },
        },
      },
      busy: {
        effect: () => {
          activityStarts += 1
        },
      },
    },
  })

  const running = actor(m, { onOutput: () => {} })

  const ignoredP = running.waitForStep((r) => r.step._tag === "ignored")
  const refusedP = running.waitForStep((r) => r.step._tag === "refused")
  const stayedP = running.waitForStep(
    (r) => r.step._tag === "stayed" && r.step.outputs.some((o) => o.n === 1),
  )
  const enteredP = running.waitForStep(
    (r) => r.step._tag === "entered" && r.step.state._tag === "busy",
  )

  running.send("noop")
  running.send("go")
  running.send("inc")
  running.send("go")

  expect((await ignoredP).step).toEqual({ _tag: "ignored" })
  expect((await refusedP).step).toEqual({ _tag: "refused", outputs: [{ _tag: "ping", n: 0 }] })
  expect((await stayedP).step).toEqual({
    _tag: "stayed",
    state: { _tag: "idle", n: 1 },
    outputs: [{ _tag: "ping", n: 1 }],
  })
  expect((await enteredP).step).toEqual({
    _tag: "entered",
    state: { _tag: "busy" },
    outputs: [],
  })
  expect(activityStarts).toBe(0)
})

test("`waitForStep` isolates throwing predicates, resolves multiple waiters on one step, and handles AbortSignal", async () => {
  type S = { readonly _tag: "a" } | { readonly _tag: "b" }
  const m = machine<{ state: S; event: { readonly _tag: "go" } }>()({
    initial: "a",
    states: {
      a: { to: "b", on: { go: "b" } },
      b: {},
    },
  })

  const running = actor(m)
  const preAborted = new AbortController()
  preAborted.abort(new Error("already aborted"))
  await expect(running.waitForStep(() => true, { signal: preAborted.signal })).rejects.toThrow(
    "already aborted",
  )

  const liveController = new AbortController()
  const wThrow = running.waitForStep(() => {
    throw new Error("bad predicate")
  })
  const w1 = running.waitForStep((r) => r.step._tag === "entered", {
    signal: liveController.signal,
  })
  const w2 = running.waitForStep((r) => r.step._tag === "entered")

  running.send("go")

  await expect(wThrow).rejects.toThrow("bad predicate")
  expect((await w1).step._tag).toBe("entered")
  expect((await w2).step._tag).toBe("entered")

  // Aborting after resolution is a no-op.
  liveController.abort(new Error("too late"))

  // Aborting mid-step skips remaining waiters.
  const running2 = actor(m)
  const midController = new AbortController()
  const wSecond = running2.waitForStep(() => true, { signal: midController.signal })
  const wFirst = running2.waitForStep(() => {
    midController.abort(new Error("aborted mid-step"))
    return true
  })
  // Attach wFirst before wSecond via a fresh actor order check:
  const running3 = actor(m)
  const c3 = new AbortController()
  const first = running3.waitForStep(() => {
    c3.abort(new Error("cancelled by first"))
    return true
  })
  const second = running3.waitForStep(() => true, { signal: c3.signal })
  running3.send("go")
  expect((await first).step._tag).toBe("entered")
  await expect(second).rejects.toThrow("cancelled by first")
  running2.send("go")
  await Promise.allSettled([wFirst, wSecond])
})

test("`waitForStep` registered inside observers skips current step, while pre-registered waiters catch same-drain follow-ups", async () => {
  type S = { readonly _tag: "a" } | { readonly _tag: "b" } | { readonly _tag: "c" }
  const m = machine<{ state: S; event: { readonly _tag: "ab" } | { readonly _tag: "bc" } }>()({
    initial: "a",
    states: {
      a: { to: "b", on: { ab: "b" } },
      b: { to: "c", on: { bc: "c" } },
      c: {},
    },
  })

  const lateWaiters: Array<
    Promise<StepRecord<S, { readonly _tag: "ab" } | { readonly _tag: "bc" }>>
  > = []
  const running = actor(m, {
    onStep: (r) => {
      if (r.step._tag === "entered" && r.step.state._tag === "b") {
        // Registered during `a -> b`: must NOT match `a -> b`, MUST match queued `b -> c`.
        lateWaiters.push(running.waitForStep((next) => next.step._tag === "entered"))
        running.send("bc")
      }
    },
  })

  // Registered before `send("ab")`: catches `b -> c` produced in the same drain.
  const preRegistered = running.waitForStep(
    (r) => r.step._tag === "entered" && r.step.state._tag === "c",
  )

  running.send("ab")

  const pre = await preRegistered
  expect(pre.step._tag === "entered" && pre.step.state._tag).toBe("c")
  expect(lateWaiters).toHaveLength(1)
  const late = await lateWaiters[0]!
  expect(late.step._tag === "entered" && late.step.state._tag).toBe("c")
})

test("`waitForStep` still settles when a listener or `onOutput` throws", async () => {
  type S = { readonly _tag: "a" } | { readonly _tag: "b" }
  const m = machine<{
    state: S
    event: { readonly _tag: "go" }
    output: { readonly _tag: "boom" }
  }>()({
    initial: "a",
    states: {
      a: {
        to: "b",
        on: {
          go: (_, __, emit) => {
            emit("boom")
            return "b"
          },
        },
      },
      b: {},
    },
  })

  const running = actor(m, {
    onOutput: () => {
      throw new Error("output threw")
    },
  })
  const settled = running.waitForStep((r) => r.step._tag === "entered")

  expect(() => running.send("go")).toThrow("output threw")
  expect((await settled).step._tag).toBe("entered")
})

test("`stop()` preserves drain lock against reentrant `send()`, snapshots waiters before abort callbacks, and resumes on `subscribe`", async () => {
  type S = { readonly _tag: "a" } | { readonly _tag: "b" } | { readonly _tag: "c" }
  type E = { readonly _tag: "go" } | { readonly _tag: "more" }
  type O = { readonly _tag: "o1" } | { readonly _tag: "o2" }

  const m = machine<{ state: S; event: E; output: O }>()({
    initial: "a",
    states: {
      a: {
        to: "b",
        on: {
          go: (_, __, emit) => {
            emit("o1")
            emit("o2")
            return "b"
          },
        },
      },
      b: { to: "c", on: { more: "c" } },
      c: {},
    },
  })

  // 1. Calling `stop()` + `send("more")` inside output 1 must NOT recursively run `b -> c` before output 2 sees `b`.
  const observedStates: Array<S["_tag"]> = []
  const running = actor(m, {
    onOutput: {
      o1: () => {
        observedStates.push(running.get()._tag)
        running.stop()
        running.send("more")
      },
      o2: () => {
        observedStates.push(running.get()._tag)
      },
    },
  })
  running.send("go")
  expect(observedStates).toEqual(["b", "b"])
  expect(running.get()).toEqual({ _tag: "c" })

  // 2. Abort callbacks run AFTER waiters are snapshotted & cleared, so an abort callback cannot
  //    settle an old waiter or have a newly registered waiter rejected by the old `stop()`.
  let starts = 0
  let freshWaiter: Promise<StepRecord<S, E>> | undefined
  const m2 = machine<{ state: S; event: E }>()({
    initial: "a",
    states: {
      a: {
        to: "b",
        on: { go: "b" },
        effect: (_, { signal }) => {
          starts += 1
          signal.addEventListener("abort", () => {
            // Registering a new waiter inside abort must NOT be rejected by the current `stop()`.
            if (!freshWaiter) {
              freshWaiter = running2.waitForStep((r) => r.step._tag === "entered")
            }
          })
        },
      },
      b: { to: "c", on: { more: "c" } },
      c: {},
    },
  })

  const running2 = actor(m2)
  const unsub = running2.subscribe(() => {})
  expect(starts).toBe(1)

  const oldWaiter = running2.waitForStep(() => true)
  running2.stop()

  await expect(oldWaiter).rejects.toBeInstanceOf(ActorStopped)
  expect(freshWaiter).toBeDefined()

  // Restartable: subscribing after `stop()` starts the activity again from current state,
  // and `freshWaiter` resolves on the next step.
  const unsub2 = running2.subscribe(() => {})
  expect(starts).toBe(2)
  running2.send("go")
  expect((await freshWaiter!).step._tag).toBe("entered")
  unsub()
  unsub2()
})

test("subscribing inside a `waitForStep` predicate on `ignored` or `refused` starts pending activities via `finally`", async () => {
  type S = { readonly _tag: "idle" }
  type E = { readonly _tag: "ignored" } | { readonly _tag: "refused" }
  let starts = 0
  const m = machine<{ state: S; event: E }>()({
    initial: "idle",
    states: {
      idle: {
        on: { refused: () => undefined },
        effect: () => {
          starts += 1
        },
      },
    },
  })

  // Case 1: subscribe during `waitForStep` predicate on `ignored` step.
  const a1 = actor(m)
  let unsub1: (() => void) | undefined
  const p1 = a1.waitForStep((r) => {
    if (r.step._tag === "ignored") unsub1 = a1.subscribe(() => {})
    return true
  })
  a1.send("ignored")
  await p1
  expect(starts).toBe(1)
  unsub1?.()

  // Case 2: subscribe during `waitForStep` predicate on `refused` step.
  const a2 = actor(m)
  let unsub2: (() => void) | undefined
  const p2 = a2.waitForStep((r) => {
    if (r.step._tag === "refused") unsub2 = a2.subscribe(() => {})
    return true
  })
  a2.send("refused")
  await p2
  expect(starts).toBe(2)
  unsub2?.()
})

test("`waitFor` checks `actor.get()` immediately, matches tag / tag array / predicate, and respects signal & stop", async () => {
  type S =
    | { readonly _tag: "idle"; readonly n: number }
    | { readonly _tag: "saving"; readonly n: number }
    | { readonly _tag: "saved"; readonly id: string }
    | { readonly _tag: "failed"; readonly reason: string }
  type E =
    | { readonly _tag: "inc" }
    | { readonly _tag: "noop" }
    | { readonly _tag: "save" }
    | { readonly _tag: "ok"; readonly id: string }
    | { readonly _tag: "err"; readonly reason: string }

  const m = machine<{ state: S; event: E }>()({
    initial: { _tag: "idle", n: 0 },
    states: {
      idle: {
        to: "saving",
        on: {
          inc: (s) => ({ _tag: "idle", n: s.n + 1 }),
          save: (s) => (s.n === 0 ? undefined : { _tag: "saving", n: s.n }),
        },
      },
      saving: {
        to: ["saved", "failed"],
        on: {
          ok: (_, { id }) => ({ _tag: "saved", id }),
          err: (_, { reason }) => ({ _tag: "failed", reason }),
        },
      },
      saved: {},
      failed: {},
    },
  })

  const running = actor(m)

  // Immediate match on current state (`actor.get()`).
  expect(await running.waitFor("idle")).toEqual({ _tag: "idle", n: 0 })
  expect(await running.waitFor(["idle", "saved"])).toEqual({ _tag: "idle", n: 0 })
  expect(await running.waitFor((s) => s._tag === "idle" && s.n === 0)).toEqual({
    _tag: "idle",
    n: 0,
  })

  // Pre-aborted signal rejects even if current state matches.
  const preAborted = new AbortController()
  preAborted.abort(new Error("aborted early"))
  await expect(running.waitFor("idle", { signal: preAborted.signal })).rejects.toThrow(
    "aborted early",
  )

  // Throwing predicate on immediate check returns a rejected promise (does not throw synchronously).
  const immediateThrow = running.waitFor(() => {
    throw new Error("boom now")
  })
  await expect(immediateThrow).rejects.toThrow("boom now")

  // Predicate is NOT re-called on ignored or refused steps.
  let predicateCalls = 0
  const reached2 = running.waitFor((s) => {
    predicateCalls += 1
    return s._tag === "idle" && s.n === 2
  })
  expect(predicateCalls).toBe(1) // initial immediate check
  running.send("noop") // ignored
  running.send("save") // refused (n === 0)
  expect(predicateCalls).toBe(1)
  running.send("inc") // n -> 1
  running.send("inc") // n -> 2
  expect(await reached2).toEqual({ _tag: "idle", n: 2 })
  expect(predicateCalls).toBe(3)

  // Tag array and exact state snapshot during synchronous multi-step drain.
  const savingP = running.waitFor("saving")
  const settledP = running.waitFor(["saved", "failed"])
  const runningDrain = actor(m, {
    onStep: (r) => {
      if (r.step._tag === "entered" && r.step.state._tag === "saving") {
        runningDrain.send({ _tag: "ok", id: "rec-1" })
      }
    },
  })
  runningDrain.send("inc")
  const midSaving = runningDrain.waitFor("saving")
  const endSaved = runningDrain.waitFor(["saved", "failed"])
  runningDrain.send("save")
  expect(await midSaving).toEqual({ _tag: "saving", n: 1 })
  expect(await endSaved).toEqual({ _tag: "saved", id: "rec-1" })

  // `actor.stop()` rejects pending `waitFor` with `ActorStopped`.
  running.stop()
  await expect(savingP).rejects.toBeInstanceOf(ActorStopped)
  await expect(settledP).rejects.toBeInstanceOf(ActorStopped)
})

test('per-state `effect` supports `key` and `resetOn: "*"`', () => {
  type S = { readonly _tag: "watching"; readonly topic: string; readonly count: number }
  type E =
    | { readonly _tag: "topic"; readonly topic: string }
    | { readonly _tag: "tick" }
    | { readonly _tag: "nope" }

  const keySignals: Array<{ readonly topic: string; readonly signal: AbortSignal }> = []
  const keyed = machine<{ state: S; event: E }>()({
    initial: { _tag: "watching", topic: "a", count: 0 },
    states: {
      watching: {
        on: {
          topic: (s, { topic }) => ({ ...s, topic }),
          tick: (s) => ({ ...s, count: s.count + 1 }),
          nope: () => undefined,
        },
        effect: {
          key: (s) => s.topic,
          start: (s, { signal }) => {
            keySignals.push({ topic: s.topic, signal })
          },
        },
      },
    },
  })

  const a = actor(keyed)
  const unsub = a.subscribe(() => {})
  expect(keySignals).toHaveLength(1)

  // Unrelated update or same key keeps effect alive.
  a.send("tick")
  a.send({ _tag: "topic", topic: "a" })
  expect(keySignals).toHaveLength(1)
  expect(keySignals[0]!.signal.aborted).toBe(false)

  // Key change aborts old effect and starts new one.
  a.send({ _tag: "topic", topic: "b" })
  expect(keySignals[0]!.signal.aborted).toBe(true)
  expect(keySignals.map((x) => x.topic)).toEqual(["a", "b"])
  unsub()

  // `resetOn: "*"` restarts on any accepted same-tag event, but NOT on refused events.
  const anySignals: Array<AbortSignal> = []
  const wildcard = machine<{ state: S; event: E }>()({
    initial: { _tag: "watching", topic: "a", count: 0 },
    states: {
      watching: {
        on: {
          topic: (s, { topic }) => ({ ...s, topic }),
          tick: (s) => s,
          nope: () => undefined,
        },
        effect: {
          resetOn: "*",
          start: (_, { signal }) => {
            anySignals.push(signal)
          },
        },
      },
    },
  })

  const b = actor(wildcard)
  const unsubB = b.subscribe(() => {})
  expect(anySignals).toHaveLength(1)
  b.send("nope")
  expect(anySignals).toHaveLength(1)
  b.send("tick")
  expect(anySignals[0]!.aborted).toBe(true)
  expect(anySignals).toHaveLength(2)
  unsubB()
})

test("`OutputMeta.subscribed` updates dynamically across outputs in a single step", () => {
  type S = { readonly _tag: "a" } | { readonly _tag: "b" }
  type O = { readonly _tag: "first" } | { readonly _tag: "second" }
  const m = machine<{ state: S; event: { readonly _tag: "go" }; output: O }>()({
    initial: { _tag: "a" },
    states: {
      a: {
        to: ["b"],
        on: {
          go: (_, __, emit) => {
            emit({ _tag: "first" })
            emit({ _tag: "second" })
            return { _tag: "b" }
          },
        },
      },
      b: { to: [] },
    },
  })

  const metas: Array<[O["_tag"], OutputMeta]> = []
  let unsub: (() => void) | undefined
  const running = actor(m, {
    onOutput: (output, meta) => {
      metas.push([output._tag, meta])
      if (output._tag === "first") unsub?.()
    },
  })
  unsub = running.subscribe(() => {})
  running.send("go")

  expect(metas).toEqual([
    ["first", { subscribed: true }],
    ["second", { subscribed: false }],
  ])
})

test("tags colliding with Object.prototype behave exactly like other states and events", () => {
  const m = machine<{
    state: { _tag: "__proto__" } | { _tag: "constructor" }
    event: { _tag: "__proto__" }
  }>()({
    initial: { _tag: "__proto__" },
    states: {
      ["__proto__"]: {
        to: ["constructor"],
        on: { ["__proto__"]: () => ({ _tag: "constructor" }) },
      },
      constructor: { to: [] },
    },
  })
  const running = actor(m)
  expect(running.can("toString" as never)).toBe(false)
  expect(m.graph["__proto__"]).toEqual(["constructor"])
  running.send("__proto__")
  expect(running.get()).toEqual({ _tag: "constructor" })
  expect(running.can("__proto__")).toBe(false)
})

test("a missing state in untyped input fails at construction with the offending path", () => {
  const define = machine<{ state: { _tag: "open" }; event: never }>()
  expect(() =>
    define({ initial: { _tag: "open" }, states: { open: { to: ["bad" as never] } } }),
  ).toThrow('Unknown state "bad" in states.open.to')
  expect(() => define({ initial: { _tag: "bad" as never }, states: { open: { to: [] } } })).toThrow(
    'Unknown state "bad" in initial',
  )
})
