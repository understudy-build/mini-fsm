import { expect, test } from "vitest"

import * as f from "../../src/index.ts"
import { manualClock } from "../../src/verify.ts"

type Event = { _tag: "tick" } | { _tag: "replace" } | { _tag: "add"; value: number }
type Counter = { _tag: "count"; n: number; generation: number }
const counter = (describe: (s: Counter, plan: f.Work<Event>) => undefined) =>
  f.machine<{ state: Counter; event: Event }>()({
    initial: { _tag: "count", n: 0, generation: 1 },
    states: {
      count: {
        to: [],
        on: {
          tick: (s) => ({ ...s, n: s.n + 1 }),
          add: (s, e) => ({ ...s, n: s.n + e.value }),
          replace: (s) => ({ ...s, generation: s.generation + 1 }),
        },
      },
    },
    use: f.work(describe),
  })

test("A pinned actor shares a single lifetime with later subscribers and stops permanently", () => {
  const observed: string[] = []
  const m = counter((_, { run }) =>
    run("feed", () => {
      observed.push("started")
      return () => {
        observed.push("closed")
      }
    }),
  )
  const running = f.actor(m)
  expect(observed).toEqual([])
  running.start().start()
  running.subscribe(() => {})()
  expect(observed).toEqual(["started"])
  running.stop()
  running.start()
  running.stop()
  expect(observed).toEqual(["started", "closed"])
})

test("Removing a key drops the event already queued behind its replacement", () => {
  const m = counter((s, { run }) => {
    if (s.generation === 2)
      run("fetch", ({ send }) => {
        send("replace")
        send("tick")
      })
  })
  const running = f.actor(m).start()
  running.send("replace")
  expect(running.get()).toEqual({ _tag: "count", n: 0, generation: 3 })
})

test("One key's abort callback cannot publish through another retiring key", () => {
  let publish: (() => void) | undefined
  const m = counter((_, { run }) => {
    run("first", ({ signal }) => {
      signal.addEventListener("abort", () => publish?.())
    })
    run("second", ({ send }) => {
      publish = () => send("tick")
    })
  })
  const running = f.actor(m).start()
  running.stop()
  expect(running.get().n).toBe(0)
})

test("An invalid plan never starts partial work and leaves the previous timer intact", () => {
  const clock = manualClock()
  const m = counter((s, { after }) => {
    after("increment", { ms: 10, event: "tick" })
    if (s.generation > 1) after("bad", { ms: -1, event: "tick" })
  })
  const running = f.actor(m, { clock }).start()
  expect(() => running.send("replace")).toThrow(/bad/)
  expect(running.get().generation).toBe(1)
  clock.advance(10)
  expect(running.get().n).toBe(1)
  expect(clock.pending).toBe(0)
})

test("An unchanged deadline gets the latest payload once and remains parked", () => {
  const clock = manualClock()
  const m = counter((s, { after }) =>
    after("one", { ms: 10, event: { _tag: "add", value: s.generation } }),
  )
  const running = f.actor(m, { clock }).start()
  clock.advance(8)
  running.send("replace")
  clock.advance(2)
  expect(running.get().n).toBe(2)
  clock.advance(10)
  expect(running.get().n).toBe(2)
})

test("Tasks report defects in completion mappers separately from request failures", async () => {
  const error = new Error("malformed reply")
  const reported = Promise.withResolvers<unknown>()
  const m = counter((_, { task }) =>
    task("reply", {
      run: async () => 1,
      done: () => {
        throw error
      },
      fail: () => "tick",
    }),
  )
  const running = f.actor(m, { onError: reported.resolve }).start()
  expect(await reported.promise).toBe(error)
  expect(running.get().n).toBe(0)
  running.stop()
})

test("Equal deadlines respect registration order and cancellation, including callbacks already due", () => {
  const clock = manualClock()
  const seen: number[] = []
  clock.schedule(5, () => {
    seen.push(clock.now())
    cancel()
    clock.schedule(0, () => seen.push(clock.now()))
  })
  const cancel = clock.schedule(5, () => seen.push(-1))
  clock.schedule(2, () => seen.push(clock.now()))
  clock.advance(10)
  expect(seen).toEqual([2, 5, 5])
  expect(clock.now()).toBe(10)
  expect(clock.pending).toBe(0)
  expect(() => clock.advance(-1)).toThrow(RangeError)
})

test("A timer already dispatched by a clock cannot touch a replacement", () => {
  const callbacks: Array<() => void> = []
  const clock = {
    now: () => 0,
    schedule: (_: number, fire: () => void) => {
      callbacks.push(fire)
      return () => {}
    },
  }
  const m = counter((s, { after }) => after(s.generation, { ms: 0, event: "tick" }))
  const running = f.actor(m, { clock }).start()
  running.send("replace")
  callbacks[0]!()
  expect(running.get().n).toBe(0)
  callbacks[1]!()
  expect(running.get().n).toBe(1)
})

test("A cleared state timer drops even if it fired inside a listener behind a queued restart", () => {
  const clock = manualClock()
  const m = f.machine<{
    state: { _tag: "open"; ticks: number }
    event: { _tag: "reset" } | { _tag: "check" }
  }>()({
    initial: { _tag: "open", ticks: 0 },
    states: {
      open: {
        to: [],
        on: { reset: (s) => ({ ...s }), check: (s) => ({ ...s }) },
        use: f.after({ resetOn: "reset", ms: 1, to: (s) => ({ ...s, ticks: s.ticks + 1 }) }),
      },
    },
  })
  const running = f
    .actor(m, {
      clock,
      onStep: ({ trigger }) => {
        if (trigger._tag === "event" && trigger.event._tag === "check") {
          running.send("reset")
          clock.advance(1)
        }
      },
    })
    .start()
  running.send("check")
  expect(running.get().ticks).toBe(0)
  clock.advance(1)
  expect(running.get().ticks).toBe(1)
  running.stop()
})

test("A key that changes from a stream to a task retires the stream first", async () => {
  const calls: string[] = []
  const m = counter((state, { run, task }) => {
    if (state.generation === 1)
      run("file", () => () => {
        calls.push("closed")
      })
    else
      task("file", {
        run: async () => {
          calls.push("download")
          return 42
        },
        done: (value) => ({ _tag: "add", value }),
        fail: () => "tick",
      })
  })
  const running = f.actor(m).start()
  running.send("replace")
  expect(calls).toEqual(["closed", "download"])
  await running.waitForStep(({ step }) => "state" in step && step.state.n === 42)
  expect(calls).toEqual(["closed", "download"])
  running.stop()
})

test("An invalid state delay leaves the previous snapshot, its resources and its waiters intact", async () => {
  const starts: string[] = []
  const m = f.machine<{
    state: { _tag: "waiting" } | { _tag: "retry"; delay: number }
    event: { _tag: "retry"; delay: number }
  }>()({
    initial: { _tag: "waiting" },
    states: {
      waiting: { to: ["retry"], on: { retry: (_, { delay }) => ({ _tag: "retry", delay }) } },
      retry: {
        to: ["waiting"],
        use: f.after(
          (s) => s.delay,
          () => ({ _tag: "waiting" }),
        ),
      },
    },
    use: f.work((state, { run }) => {
      if (state._tag === "waiting")
        run("wait", () => {
          starts.push("start")
          return () => {
            starts.push("stop")
          }
        })
    }),
  })
  const running = f.actor(m, { clock: manualClock() }).start()
  const next = running.waitFor("retry")
  expect(() => running.send({ _tag: "retry", delay: -1 })).toThrow(RangeError)
  expect(running.get()).toEqual(m.initial)
  expect(starts).toEqual(["start"])
  running.send({ _tag: "retry", delay: 500 })
  expect((await next).delay).toBe(500)
  expect(starts).toEqual(["start", "stop"])
  running.stop()
})

test("Synchronous startup can leave and return to the same snapshot with one stream per visit", () => {
  const home = { _tag: "home" } as const
  const calls: string[] = []
  const m = f.machine<{
    state: typeof home | { _tag: "away" }
    event: { _tag: "leave" } | { _tag: "back" }
  }>()({
    initial: home,
    states: {
      home: { to: ["away"], on: { leave: () => ({ _tag: "away" }) } },
      away: { to: ["home"], on: { back: () => home } },
    },
    use: f.work((s, { run }) => {
      if (s._tag === "away") {
        run("return", ({ send }) => send("back"))
        return
      }
      run("enter", ({ send }) => {
        calls.push("enter")
        if (calls.length === 1) send("leave")
      })
      run("stream", () => {
        calls.push("start")
        return () => {
          calls.push("stop")
        }
      })
    }),
  })
  const running = f.actor(m).start()
  running.stop()
  expect(calls).toEqual(["enter", "start", "stop", "enter", "start", "stop"])
})

test("An already aborted wait rejects even if the actor already has the requested state", async () => {
  const running = f.actor(counter(() => {}))
  const error = new Error("cancelled")
  await expect(running.waitFor("count", { signal: AbortSignal.abort(error) })).rejects.toBe(error)
})

test("Timing and drain budgets reject non-progressing numeric inputs", () => {
  for (const maxSteps of [0, -1, 0.1, NaN]) {
    expect(() =>
      f.actor(
        counter(() => {}),
        { maxSteps },
      ),
    ).toThrow(RangeError)
  }
  expect(() => manualClock().advance(Number.MAX_VALUE)).toThrow(RangeError)
  const m = counter((_, { after }) => after("bad", { ms: Number.MAX_VALUE, event: "tick" }))
  expect(() => f.actor(m).start()).toThrow(RangeError)
})

test("Only a live synchronous work projection can declare jobs with finite keys", () => {
  let late: f.Work<Event>["run"] | undefined
  const m = counter((state, { run }) => {
    late = run
    if (state.n) run(Infinity, () => {})
  })
  const running = f.actor(m).start()
  expect(() => late?.("late", () => {})).toThrow(/synchronously/)
  expect(() => running.send("tick")).toThrow(/finite number/)
  expect(running.get().n).toBe(0)
})

test("Tasks receive only the invoke scope, even when the actor owns a clock", async () => {
  const shape = Promise.withResolvers<string[]>()
  const m = counter((_, { task }) =>
    task("one", {
      run: async (scope) => shape.resolve(Object.keys(scope)),
      done: () => "tick",
      fail: () => "replace",
    }),
  )
  const running = f.actor(m, { clock: manualClock() }).start()
  expect(await shape.promise).toEqual(["signal"])
  running.stop()
})

test("A synchronous send during startup cannot mask a thrown error or outrun cleanup", () => {
  const calls: string[] = []
  const error = new Error("bad subscription")
  const errors: unknown[] = []
  const m = counter(({ generation }, { run }) => {
    if (generation === 1) {
      run("broken", ({ send }) => {
        send("replace")
        throw error
      })
      run("original", () => () => {
        calls.push("released")
      })
    } else
      run("replacement", () => {
        calls.push("replaced")
      })
  })
  const running = f.actor(m, { onError: (e) => errors.push(e) })
  const off = running.subscribe(() => {})
  expect(errors).toEqual([error])
  expect(calls).toEqual(["released", "replaced"])
  off()
})

test("The manual clock rejects recursion and bounds zero-delay feedback without losing due work", () => {
  const clock = manualClock()
  clock.schedule(1, () => clock.advance(2))
  expect(() => clock.advance(3)).toThrow(/own callback/)
  expect(clock.now()).toBe(1)
  let count = 0
  const again = () => {
    if (++count <= 10_000) clock.schedule(0, again)
  }
  clock.schedule(0, again)
  expect(() => clock.advance(1)).toThrow(/10,000/)
  expect(count).toBe(10_000)
  clock.advance(1)
  expect(count).toBe(10_001)
  expect(clock.now()).toBe(2)
})

test("A failed clock read during an update leaves the same deadline eligible for retry", () => {
  const clock = manualClock()
  let available = false
  const m = counter(({ n }, { after }) => {
    if (n) after("alarm", { at: 5, event: "replace" })
  })
  const running = f
    .actor(m, {
      clock: {
        schedule: clock.schedule,
        now: () => {
          if (!available) throw new Error("clock offline")
          return clock.now()
        },
      },
    })
    .start()
  expect(() => running.send("tick")).toThrow("clock offline")
  available = true
  running.send("tick")
  clock.advance(5)
  expect(running.get().generation).toBe(2)
  running.stop()
})

test.each(["state", "keyed"])(
  "A failed %s timer preserves sibling work, queued events and same-state retries",
  (kind) => {
    const clock = manualClock()
    let offline = true
    const starts: string[] = []
    const steps: string[] = []
    const m = f.machine<{
      state: { _tag: "idle" } | { _tag: "waiting" } | { _tag: "done" }
      event: { _tag: "begin" } | { _tag: "ready" } | { _tag: "retry" } | { _tag: "finish" }
    }>()({
      initial: "idle",
      states: {
        idle: { to: "waiting", on: { begin: "waiting" } },
        waiting: {
          to: "done",
          on: { retry: (s) => s, finish: "done" },
          use: f.after(kind === "state" ? 5 : undefined, "done"),
        },
        done: {},
      },
      use: f.work((s, { run, after }) => {
        if (s._tag !== "waiting") return
        run("source", ({ send }) => send("ready"))
        if (kind === "keyed") after("timeout", { ms: 5, event: "finish" })
        run("stream", () => {
          starts.push("stream")
        })
      }),
    })
    const running = f
      .actor(m, {
        clock: {
          now: clock.now,
          schedule: (ms, fire) => {
            if (offline) throw new Error("offline")
            return clock.schedule(ms, fire)
          },
        },
        onStep: ({ trigger }) => {
          if (trigger._tag === "event") steps.push(trigger.event._tag)
        },
      })
      .start()

    expect(() => running.send("begin")).toThrow("offline")
    expect(running.get()._tag).toBe("waiting")
    expect(starts).toEqual(["stream"])
    expect(steps).toEqual(["begin", "ready"])
    offline = false
    running.send("retry")
    expect(starts).toEqual(["stream"])
    expect(clock.pending).toBe(1)
    clock.advance(5)
    expect(running.get()._tag).toBe("done")
    running.stop()
  },
)
