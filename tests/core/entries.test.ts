import { expect, expectTypeOf, test } from "vitest"

import { actor, machine, type InvokeBuilder } from "../../src/index.ts"
import { manualClock } from "../../src/verify.ts"
import { after, invoke, work, withWork } from "../../src/work.ts"

type Door = {
  state: { _tag: "open" } | { _tag: "closed" }
  event: { _tag: "open" } | { _tag: "close" }
}

test("an event-driven actor queues sends from outputs and resolves state waits", async () => {
  const door = machine<Door & { output: { _tag: "bell" } }>()({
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
  const running = actor(door, { onOutput: { bell: () => running.send("close") } })
  const seen: string[] = []
  running.subscribe((state) => seen.push(state._tag))
  const opened = running.waitFor("open")
  running.send("open")
  await expect(opened).resolves.toEqual({ _tag: "open" })
  expect(seen).toEqual(["closed", "open", "closed"])
  running.stop()
})

test("only the machine definition needs the work import to schedule a timer", () => {
  const definition = {
    initial: "open",
    states: { open: { to: "closed", after: { ms: 10, to: "closed" } }, closed: {} },
  } as const
  // @ts-expect-error A timer requires the machine builder from /work.
  expect(() => machine<Door>()(definition)).toThrow("@understudy-build/mini-fsm/work")

  const clock = manualClock()
  const running = actor(withWork({ after })<Door>()(definition), { clock }).start()
  clock.advance(10)
  expect(running.get()).toEqual({ _tag: "closed" })
  running.stop()
})

test("the core rejects keyed work at definition time instead of ignoring it", () => {
  const definition = {
    initial: "closed",
    states: { open: {}, closed: {} },
    work: () => undefined,
  } as const
  // @ts-expect-error Keyed work requires the machine builder from /work.
  expect(() => machine<Door>()(definition)).toThrow("@understudy-build/mini-fsm/work")
})

test("selected features bound the definition even when it comes from a variable", () => {
  const started = withWork({ invoke })<Door>()
  const timed = withWork({ after })<Door>()
  const keyed = withWork({ work })<Door>()
  const timer = {
    initial: "open",
    states: { open: { to: "closed", after: { ms: 1, to: "closed" } }, closed: {} },
  } as const
  // @ts-expect-error Selecting invoke does not enable state timers.
  expect(() => started(timer)).toThrow("withWork({ after })")

  const stream = {
    initial: "closed",
    states: { closed: {}, open: {} },
    work: () => undefined,
  } as const
  // @ts-expect-error Selecting a state timer does not enable keyed work.
  expect(() => timed(stream)).toThrow("withWork({ work })")

  const request = {
    initial: "open",
    states: {
      open: {
        to: "closed",
        invoke: (
          task: InvokeBuilder<
            Door["state"],
            "open",
            "open" | "closed",
            Door["event"],
            never,
            never
          >,
        ) => task({ run: () => Promise.resolve(), done: "closed", fail: "closed" }),
      },
      closed: {},
    },
  } as const
  expect(started(request).done({ _tag: "open" }, undefined)).toMatchObject({
    state: { _tag: "closed" },
  })
  // @ts-expect-error Keyed tasks do not enable state requests.
  expect(() => keyed(request)).toThrow("withWork({ invoke })")

  const shared = {
    initial: "open",
    states: { open: {}, closed: {} },
    effect: { watch: { from: "*", start: () => {} } },
  } as const
  // @ts-expect-error A shared effect must be enabled separately.
  expect(() => keyed(shared)).toThrow("withWork({ effect })")
})

test("a timeout cancels an invocation without adding keyed work", async () => {
  const clock = manualClock()
  const pending = Promise.withResolvers<string>()
  const signals: AbortSignal[] = []
  const request = withWork({ after, invoke })<{
    state: { _tag: "loading" } | { _tag: "expired" } | { _tag: "ready"; value: string }
    event: { _tag: "cancel" }
  }>()({
    initial: "loading",
    states: {
      loading: {
        to: ["expired", "ready"],
        invoke: (task) =>
          task({
            run: (_, { signal }) => {
              signals.push(signal)
              return pending.promise
            },
            done: (_, value) => ({ _tag: "ready", value }),
            fail: "expired",
          }),
        after: { ms: 5, to: "expired" },
      },
      expired: {},
      ready: {},
    },
  })
  const running = actor(request, { clock }).start()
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
  const session = withWork({ work, invoke, after })<{
    state: { _tag: "open"; revision: number } | { _tag: "expired" }
    event: { _tag: "replace" }
  }>()({
    initial: { _tag: "open", revision: 0 },
    states: {
      open: {
        to: "expired",
        on: { replace: () => ({ _tag: "open", revision: 1 }) },
        after: { ms: 10, to: "expired", resetOn: "replace" },
        invoke: (task) =>
          task({
            run: (_, { signal }) => {
              signals.push(signal)
              return new Promise<never>(() => {})
            },
            done: "expired",
            fail: "expired",
            resetOn: "replace",
          }),
      },
      expired: {},
    },
    work: (s) => {
      if (s._tag === "open" && s.revision === 1) throw new Error("invalid plan")
    },
  })
  const running = actor(session, { clock }).start()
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
  const door = withWork({ after })<Door>()({
    initial: "closed",
    states: {
      closed: { to: "open", on: { open: "open" } },
      open: { to: "closed", after: { ms: () => ++reads, to: "closed" } },
    },
  })
  const running = actor(door, { clock })
  const seen: string[] = []
  running.subscribe((state) => {
    seen.push(state._tag)
    if (seen.length === 1) running.send("open")
  })
  clock.advance(1)
  expect(seen).toEqual(["closed", "open", "closed"])
  running.stop()
})
