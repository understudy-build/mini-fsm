import { expect, expectTypeOf, test } from "vitest"

import * as f from "../../src/index.ts"
import { manualClock } from "../../src/verify.ts"

type Door = {
  state: { _tag: "open" } | { _tag: "closed" }
  event: { _tag: "open" } | { _tag: "close" }
}

test("an event-driven actor queues sends from outputs and resolves state waits", async () => {
  const door = f.machine<Door & { output: { _tag: "bell" } }>()({
    initial: "closed",
    states: {
      closed: {
        to: "open",
        on: {
          open: (_, __, emit) => {
            emit("bell")
            return "open"
          },
        },
      },
      open: { to: "closed", on: { close: "closed" } },
    },
  })
  const step = door.transition({ _tag: "open" }, "close")
  expectTypeOf(step.state._tag).toEqualTypeOf<"closed">()
  const running = f.actor(door, { onOutput: { bell: () => running.send("close") } })
  const seen: string[] = []
  running.subscribe((state) => seen.push(state._tag))
  const opened = running.waitFor("open")
  running.send("open")
  await expect(opened).resolves.toEqual({ _tag: "open" })
  expect(seen).toEqual(["closed", "open", "closed"])
  running.stop()
})

test("a timeout cancels an invocation without adding keyed work", async () => {
  const clock = manualClock()
  const pending = Promise.withResolvers<string>()
  const signals: AbortSignal[] = []
  const request = f.machine<{
    state: { _tag: "loading" } | { _tag: "expired" } | { _tag: "ready"; value: string }
    event: { _tag: "cancel" }
  }>()({
    initial: "loading",
    states: {
      loading: {
        to: ["expired", "ready"],
        use: [
          f.invoke({
            run: (_, { signal }) => {
              signals.push(signal)
              return pending.promise
            },
            done: (_, value) => ({ _tag: "ready", value }),
            fail: "expired",
          }),
          f.after(5, "expired"),
        ],
      },
      expired: {},
      ready: {},
    },
  })
  const running = f.actor(request, { clock }).start()
  expect(request.done({ _tag: "loading" }, "ok")).toMatchObject({
    state: { _tag: "ready", value: "ok" },
  })
  clock.advance(5)
  expect(signals[0]?.aborted).toBe(true)
  pending.resolve("late")
  await pending.promise
  expect(running.get()).toEqual({ _tag: "expired" })
  running.stop()
})

test("a rejected keyed plan preserves the previous state timer and request", () => {
  const clock = manualClock()
  const signals: AbortSignal[] = []
  const session = f.machine<{
    state: { _tag: "open"; revision: number } | { _tag: "expired" }
    event: { _tag: "replace" }
  }>()({
    initial: { _tag: "open", revision: 0 },
    states: {
      open: {
        to: "expired",
        on: { replace: () => ({ _tag: "open", revision: 1 }) },
        use: [
          f.after({ ms: 10, to: "expired", resetOn: "replace" }),
          f.invoke({
            run: (_, { signal }) => {
              signals.push(signal)
              return new Promise<never>(() => {})
            },
            done: "expired",
            fail: "expired",
            resetOn: "replace",
          }),
        ],
      },
      expired: {},
    },
    use: f.work((s) => {
      if (s._tag === "open" && s.revision === 1) throw new Error("invalid plan")
    }),
  })
  const running = f.actor(session, { clock }).start()
  clock.advance(7)
  expect(() => running.send("replace")).toThrow("invalid plan")
  expect(running.get()).toEqual(session.initial)
  expect(signals[0]?.aborted).toBe(false)
  clock.advance(3)
  expect(running.get()).toEqual({ _tag: "expired" })
  expect(signals[0]?.aborted).toBe(true)
  running.stop()
})

test("sending from the initial subscription prepares the timer only once", () => {
  const clock = manualClock()
  let reads = 0
  const door = f.machine<Door>()({
    initial: "closed",
    states: {
      closed: { to: "open", on: { open: "open" } },
      open: { to: "closed", use: f.after(() => ++reads, "closed") },
    },
  })
  const running = f.actor(door, { clock })
  const seen: string[] = []
  running.subscribe((state) => {
    seen.push(state._tag)
    if (seen.length === 1) running.send("open")
  })
  clock.advance(1)
  expect(seen).toEqual(["closed", "open", "closed"])
  running.stop()
})

test("a scoped effect and keyed work can share a name and release independently", () => {
  const events: string[] = []
  const door = f.machine<Door>()({
    initial: "open",
    states: {
      open: { to: "closed", on: { close: "closed" } },
      closed: {},
    },
    use: [
      f.effects({
        watch: {
          from: ["open", "closed"],
          start: (_, { signal }) => {
            events.push("watch")
            signal.addEventListener("abort", () => events.push("unwatch"))
          },
        },
      }),
      f.work((s, { run }) => {
        if (s._tag !== "open") return
        run("watch", () => {
          events.push("open")
          return () => {
            events.push("close")
          }
        })
      }),
    ],
  })
  const running = f.actor(door).start()
  running.send("close")
  expect(events).toEqual(["watch", "open", "close"])
  running.stop()
  expect(events).toEqual(["watch", "open", "close", "unwatch"])
})

test("a state rejects duplicate timers or competing activities before activation", () => {
  const door = f.machine<Door>()
  expect(() =>
    door({
      initial: "open",
      states: {
        open: {
          use: [
            // @ts-expect-error A state owns one timer.
            f.after(1, "open"),
            f.after(2, "open"),
          ],
        },
        closed: {},
      },
    }),
  ).toThrow(/duplicate "after"/)
  expect(() =>
    door({
      initial: "open",
      states: {
        open: {
          use: [
            f.effect(() => {}),
            // @ts-expect-error A stream and request compete for the same state activity.
            f.invoke({ run: () => Promise.resolve(), done: "open", fail: "open" }),
          ],
        },
        closed: {},
      },
    }),
  ).toThrow(/duplicate "invoke"/)
})

test("the machine rejects duplicate plans and declarations in the wrong scope", () => {
  const door = f.machine<Door>()
  const base = { initial: "open", states: { open: {}, closed: {} } } as const
  const plan = f.work<Door>(() => {})
  expect(() =>
    door({
      ...base,
      // @ts-expect-error There is only one set of keyed jobs.
      use: [plan, plan],
    }),
  ).toThrow(/duplicate "work"/)
  expect(() =>
    door({
      ...base,
      // @ts-expect-error State timers belong to a state.
      use: f.after(5, "closed"),
    }),
  ).toThrow(/"after" in machine/)
  expect(() =>
    door({
      ...base,
      states: {
        // @ts-expect-error Keyed jobs belong to the machine.
        open: { use: f.work(() => {}) },
        closed: {},
      },
    }),
  ).toThrow(/"work" in state "open"/)
})
