import { expect, test } from "vitest"

import * as f from "../../src/index.ts"
import { manualClock } from "../../src/verify.ts"

const fail = (where: string) => {
  throw new Error(where)
}

test("Idle teardown detaches the old timer, scoped effect and activity before cleanup reactivates them", () => {
  const clock = manualClock()
  const signals: AbortSignal[] = []
  let closed = 0
  const m = f.machine<{ state: { _tag: "waiting" } | { _tag: "done" }; event: never }>()({
    initial: { _tag: "waiting" },
    states: {
      waiting: {
        to: ["done"],
        use: [
          f.effect((_, { signal }) => {
            signals.push(signal)
          }),
          f.after(5, () => ({ _tag: "done" })),
        ],
      },
      done: { to: [] },
    },
    use: [
      f.effects({
        watch: {
          from: ["waiting"],
          start: (_, { signal }) => {
            signals.push(signal)
          },
        },
      }),
      f.work((s, { run }) => {
        if (s._tag === "waiting")
          run("watch", ({ signal }) => {
            signals.push(signal)
            return () => {
              if (++closed !== 1) return
              clock.advance(5)
              running.start()
            }
          })
      }),
    ],
  })
  const running = f.actor(m, { clock })
  running.subscribe(() => {})()
  expect(running.get()._tag).toBe("waiting")
  expect(signals.map((s) => s.aborted)).toEqual([true, true, true, false, false, false])
  expect(clock.pending).toBe(1)
  clock.advance(5)
  expect(running.get()._tag).toBe("done")
  expect(closed).toBe(2)
  expect(signals.every((s) => s.aborted)).toBe(true)
})

test("An abort listener can stop a transition before commit or save", async () => {
  const m = f.machine<{ state: { _tag: "open" } | { _tag: "done" }; event: { _tag: "close" } }>()({
    initial: { _tag: "open" },
    states: {
      open: {
        to: ["done"],
        on: { close: () => ({ _tag: "done" }) },
        use: f.effect((_, { signal }) => signal.addEventListener("abort", () => running.stop())),
      },
      done: { to: [] },
    },
  })
  const saved: string[] = []
  const running = f.actor(m, { slot: { load: () => undefined, save: (s) => saved.push(s._tag) } })
  running.start()
  const done = running.waitFor("done")
  running.send("close")
  expect(running.get()).toEqual(m.initial)
  expect(saved).toEqual([])
  await expect(done).rejects.toBeInstanceOf(f.ActorStopped)
})

test("Synchronous faults preserve commit order, sibling delivery and the next activity", () => {
  const seen: string[] = []
  const m = f.machine<{
    state: { _tag: "open" } | { _tag: "done" }
    event: { _tag: "finish" }
    output: { _tag: "log" } | { _tag: "notify" }
  }>()({
    initial: { _tag: "open" },
    states: {
      open: {
        to: ["done"],
        on: {
          finish: (_, __, emit) => {
            emit({ _tag: "log" })
            emit({ _tag: "notify" })
            return { _tag: "done" }
          },
        },
      },
      done: {
        to: [],
        use: f.effect(() => {
          seen.push("run")
        }),
      },
    },
    use: f.work((s, { run }) => {
      if (s._tag === "open") {
        run("a", () => () => fail("close a"))
        run("b", () => () => fail("close b"))
      }
    }),
  })
  const running = f.actor(m, {
    slot: { load: () => undefined, save: () => fail("save") },
    onStep: () => fail("step"),
    onOutput: (o) => {
      if (o._tag === "log") fail("log")
      seen.push(o._tag)
    },
  })
  running.subscribe((s) => {
    if (s._tag === "done") fail("listener")
  })
  running.subscribe((s) => seen.push(s._tag))
  expect(() => running.send("finish")).toThrow(
    expect.objectContaining({
      name: "AggregateError",
      errors: ["close a", "close b", "save", "step", "listener", "log"].map(
        (message) => new Error(message),
      ),
    }),
  )
  expect(seen).toEqual(["open", "done", "notify", "run"])
})

test("Stopping from a listener cuts off subsequent listeners and outputs", () => {
  const m = f.machine<{
    state: { _tag: "open" }
    event: { _tag: "tick" }
    output: { _tag: "ping" }
  }>()({
    initial: { _tag: "open" },
    states: {
      open: {
        to: [],
        on: {
          tick: (s, _, emit) => {
            emit({ _tag: "ping" })
            return { ...s }
          },
        },
      },
    },
  })
  const seen: string[] = []
  const running = f.actor(m, { onOutput: () => seen.push("ping") })
  running.subscribe(() => {
    if (seen.length) running.stop()
  })
  running.subscribe(() => seen.push("listener"))
  running.send("tick")
  expect(seen).toEqual(["listener"])
  expect(running.stopped).toBe(true)
})

test("A detached chain retains work across unmount, then goes idle until the next activation", () => {
  const clock = manualClock()
  const log: string[] = []
  const m = f.machine<{
    state: { _tag: "idle" } | { _tag: "one" } | { _tag: "two" }
    event: { _tag: "go" } | { _tag: "finish" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: {
        to: ["one"],
        on: { go: () => ({ _tag: "one" }) },
        use: f.effect(() => {
          log.push("idle")
        }),
      },
      one: { to: ["two"], detached: true, use: f.after(5, () => ({ _tag: "two" })) },
      two: { to: ["idle"], detached: true, on: { finish: () => ({ _tag: "idle" }) } },
    },
    use: f.work((s, { run, after }) => {
      if (s._tag === "idle") return
      run("session", () => {
        log.push("open")
        return () => {
          log.push("close")
        }
      })
      if (s._tag === "two") after("finish", { ms: 5, event: "finish" })
    }),
  })
  const running = f.actor(m, { clock })
  running.send("go")
  expect(clock.pending).toBe(0)
  running.subscribe(() => {})()
  clock.advance(10)
  expect(running.get()._tag).toBe("idle")
  running.send("go")
  expect(clock.pending).toBe(0)
  expect(log).toEqual(["open", "close"])
  running.subscribe(() => {})()
  running.stop()
  expect(clock.pending).toBe(0)
  expect(log).toEqual(["open", "close", "open", "close"])
})

test("A failed activation rolls back detached ownership", () => {
  const clock = manualClock()
  const m = f.machine<{ state: { _tag: "wait"; ms: number }; event: { _tag: "retry" } }>()({
    initial: { _tag: "wait", ms: -1 },
    states: {
      wait: {
        to: [],
        detached: true,
        on: { retry: (s) => ({ ...s, ms: 1 }) },
        use: f.after(
          (s) => s.ms,
          (s) => s,
        ),
      },
    },
  })
  const running = f.actor(m, { clock })
  expect(() => running.subscribe(() => {})).toThrow(RangeError)
  expect(() => running.start()).toThrow(RangeError)
  running.send("retry")
  expect(clock.pending).toBe(0)
  running.start()
  expect(clock.pending).toBe(1)
})

test("A scheduler failure after startup tears down the detached activity and permits retry", () => {
  const clock = manualClock()
  const signals: AbortSignal[] = []
  const m = f.machine<{ state: { _tag: "polling" }; event: { _tag: "refresh" } }>()({
    initial: { _tag: "polling" },
    states: {
      polling: {
        to: [],
        detached: true,
        use: [
          f.effect((_, { signal }) => {
            signals.push(signal)
          }),
          f.after(5, (s) => s),
        ],
        on: { refresh: (s) => ({ ...s }) },
      },
    },
  })
  let unavailable = true
  const running = f.actor(m, {
    clock: {
      now: clock.now,
      schedule: (ms, fire) => {
        if (unavailable) throw new Error("scheduler offline")
        return clock.schedule(ms, fire)
      },
    },
  })
  expect(() => running.start()).toThrow("scheduler offline")
  unavailable = false
  running.send("refresh")
  expect(signals.map((s) => s.aborted)).toEqual([true])
  expect(clock.pending).toBe(0)
  running.subscribe(() => {})()
  expect(signals.map((s) => s.aborted)).toEqual([true, false])
  expect(clock.pending).toBe(1)
  running.stop()
})

test("Terminal cleanup reports every synchronous failure and still rejects pending waits", async () => {
  const m = f.machine<{ state: { _tag: "open" }; event: never }>()({
    initial: { _tag: "open" },
    states: { open: { to: [] } },
    use: f.work((_, { run }) => {
      for (const name of ["first", "second"])
        run(name, () => () => {
          throw new Error(name)
        })
    }),
  })
  const running = f.actor(m).start()
  const pending = running.waitForStep(() => true)
  expect(running.stop).toThrow(
    expect.objectContaining({
      name: "AggregateError",
      errors: [new Error("first"), new Error("second")],
    }),
  )
  await expect(pending).rejects.toBeInstanceOf(f.ActorStopped)
  expect(running.stop).not.toThrow()
})

test("Leaving detached work rechecks ownership if cleanup removes the last subscriber", () => {
  const clock = manualClock()
  const signals: AbortSignal[] = []
  const m = f.machine<{
    state: { _tag: "saving" } | { _tag: "waiting" } | { _tag: "done" }
    event: { _tag: "saved" }
  }>()({
    initial: { _tag: "saving" },
    states: {
      saving: { to: ["waiting"], detached: true, on: { saved: () => ({ _tag: "waiting" }) } },
      waiting: { to: ["done"], use: f.after(5, () => ({ _tag: "done" })) },
      done: { to: [] },
    },
    use: [
      f.effects({
        connection: {
          from: "*",
          start: (_, { signal }) => {
            signals.push(signal)
          },
        },
      }),
      f.work((s, { run }) => {
        run("stream", ({ signal }) => {
          signals.push(signal)
        })
        if (s._tag === "saving") run("editor", () => () => unsubscribe())
      }),
    ],
  })
  const running = f.actor(m, { clock })
  const unsubscribe = running.subscribe(() => {})
  running.send("saved")
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
  expect(clock.pending).toBe(0)
  running.start()
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false, false])
  clock.advance(5)
  expect(running.get()._tag).toBe("done")
  running.stop()
})

test("A replacement subscriber during startup reactivates the committed state", () => {
  const clock = manualClock()
  const signals: AbortSignal[] = []
  const m = f.machine<{
    state: { _tag: "idle" } | { _tag: "waiting" } | { _tag: "done" }
    event: { _tag: "begin" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: { to: ["waiting"], on: { begin: () => ({ _tag: "waiting" }) } },
      waiting: {
        to: ["done"],
        use: [
          f.effect((_, { signal }) => {
            signals.push(signal)
            if (signals.length === 1) {
              unsubscribe()
              running.subscribe(() => {})
            }
          }),
          f.after(1, () => ({ _tag: "done" })),
        ],
      },
      done: { to: [] },
    },
  })
  const running = f.actor(m, { clock })
  const unsubscribe = running.subscribe(() => {})
  running.send("begin")
  expect(signals.map((s) => s.aborted)).toEqual([true, false])
  clock.advance(1)
  expect(running.get()._tag).toBe("done")
})

test("Repeated subscriber replacement during keyed startup consumes the same synchronous budget as sends", () => {
  let starts = 0
  const m = f.machine<{ state: { _tag: "idle" } | { _tag: "busy" }; event: { _tag: "begin" } }>()({
    initial: { _tag: "idle" },
    states: { idle: { to: ["busy"], on: { begin: () => ({ _tag: "busy" }) } }, busy: { to: [] } },
    use: f.work((s, { run }) => {
      if (s._tag === "busy")
        run("connection", () => {
          starts++
          unsubscribe()
          unsubscribe = running.subscribe(() => {})
        })
    }),
  })
  const running = f.actor(m, { maxSteps: 3 })
  let unsubscribe = running.subscribe(() => {})
  expect(() => running.send("begin")).toThrow(
    expect.objectContaining({ _tag: "StepLimit", limit: 3, state: "busy", trigger: "start" }),
  )
  expect(starts).toBe(3)
  running.stop()
})

test("A failed keyed deadline rolls back detached startup and can be scheduled again", () => {
  const clock = manualClock()
  let unavailable = true
  const m = f.machine<{
    state: { _tag: "waiting" } | { _tag: "done" }
    event: { _tag: "finish" } | { _tag: "update" }
  }>()({
    initial: { _tag: "waiting" },
    states: {
      waiting: {
        detached: true,
        to: ["done"],
        on: { finish: () => ({ _tag: "done" }), update: (s) => ({ ...s }) },
      },
      done: { to: [] },
    },
    use: f.work((s, { after }) => {
      if (s._tag === "waiting") after("finish", { at: 5, event: "finish" })
    }),
  })
  const reported: unknown[] = []
  const running = f.actor(m, {
    clock: {
      now: clock.now,
      schedule: (ms, fire) => {
        if (unavailable) throw new Error("offline")
        return clock.schedule(ms, fire)
      },
    },
    onError: (e) => reported.push(e),
  })
  expect(running.start).toThrow("offline")
  unavailable = false
  running.send("update")
  expect(clock.pending).toBe(0)
  running.start()
  clock.advance(5)
  expect(running.get()._tag).toBe("done")
  expect(reported).toEqual([])
})

test("Activation rollback preserves an AggregateError thrown by a single observer", () => {
  const failure = new AggregateError([new Error("offline")], "Cannot connect")
  const m = f.machine<{ state: { _tag: "ready" }; event: { _tag: "begin" } }>()({
    initial: "ready",
    states: { ready: { on: { begin: (s) => s }, use: f.effect((_, { send }) => send("begin")) } },
  })
  const running = f.actor(m, {
    onStep: () => {
      throw failure
    },
  })
  let caught: unknown
  try {
    running.start()
  } catch (error) {
    caught = error
  }
  expect(caught).toBe(failure)
})

test("Activation rollback preserves sibling and cleanup errors in a single aggregate", () => {
  const m = f.machine<{ state: { _tag: "ready"; started: boolean }; event: { _tag: "begin" } }>()({
    initial: { _tag: "ready", started: false },
    states: { ready: { to: [], on: { begin: (s) => ({ ...s, started: true }) } } },
    use: f.work((_, { run }) =>
      run("request", ({ send }) => {
        send("begin")
        return () => fail("cleanup")
      }),
    ),
  })
  const running = f.actor(m, {
    onStep: () => fail("step"),
    slot: { load: () => undefined, save: () => fail("save") },
  })
  expect(running.start).toThrow(
    expect.objectContaining({
      name: "AggregateError",
      errors: ["save", "step", "cleanup"].map((message) => new Error(message)),
    }),
  )
})

test("The initial subscriber can leave a state before its effects start", () => {
  const started: string[] = []
  const m = f.machine<{
    state: { _tag: "loading" } | { _tag: "ready" }
    event: { _tag: "cached" }
  }>()({
    initial: { _tag: "loading" },
    states: {
      loading: {
        to: ["ready"],
        on: { cached: () => ({ _tag: "ready" }) },
        use: f.effect(() => {
          started.push("loading")
        }),
      },
      ready: {
        to: [],
        use: f.effect(() => {
          started.push("ready")
        }),
      },
    },
  })
  const running = f.actor(m)
  running.subscribe((s) => {
    if (s._tag === "loading") running.send("cached")
  })
  expect(started).toEqual(["ready"])
})
