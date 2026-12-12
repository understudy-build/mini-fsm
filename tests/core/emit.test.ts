import { afterEach, expect, test, vi } from "vitest"

import { actor, IllegalTransition, machine, type Emit } from "../../src/index.ts"
import { verify } from "../../src/verify.ts"
import { cartMachine, formatOutput, shop, type Cart } from "../shop.ts"

afterEach(() => {
  vi.unstubAllGlobals()
})

test("an output runs once per send, however many listen", () => {
  const lines: Array<string> = []
  const running = actor(cartMachine, { onOutput: (output) => lines.push(formatOutput(output)) })
  running.subscribe(() => {})
  running.subscribe(() => {})

  running.send({ _tag: "add" })
  running.send({ _tag: "add" })

  expect(lines).toEqual(["toast: Added", "toast: Added"])
})

test("a refused step runs its outputs and notifies no listener", () => {
  const lines: Array<string> = []
  const running = actor(cartMachine, { onOutput: (output) => lines.push(formatOutput(output)) })
  const seen: Array<Cart> = []
  running.subscribe((state) => seen.push(state))

  running.send({ _tag: "pay" })

  expect(lines).toEqual(["toast: Your cart is empty"])
  expect(seen).toEqual([{ _tag: "cart", items: 0 }])
})

test("a refused step leaves the running activity running", () => {
  const signals: Array<AbortSignal> = []
  type Door = { _tag: "closed"; locked: boolean }
  const door = machine<{ state: Door; event: { _tag: "open" }; output: { _tag: "locked" } }>()({
    initial: { _tag: "closed", locked: true },
    states: {
      closed: {
        to: [],
        on: {
          open: (state, _, emit) => {
            emit({ _tag: "locked" })
            return state
          },
        },
        restart: ["open"],
        run: (_, { signal }) => {
          signals.push(signal)
        },
      },
    },
  })
  const running = actor(door, { onOutput: () => {} })
  running.subscribe(() => {})

  running.send({ _tag: "open" })

  expect(signals.map((signal) => signal.aborted)).toEqual([false])
})

test("listeners see the new state before outputs run, and outputs run before `run`", () => {
  const lines: Array<string> = []
  const running = actor(
    shop(() => lines.push("charge")),
    { onOutput: (output) => lines.push(formatOutput(output)) },
  )
  running.subscribe((state) => lines.push(`listener: ${state._tag}`))

  running.send({ _tag: "add" })
  running.send({ _tag: "pay" })

  expect(lines).toEqual([
    "listener: cart",
    "listener: cart",
    "toast: Added",
    "listener: paying",
    "toast: Paying",
    "track: pay",
    "charge",
  ])
})

test("a synchronous send from `onOutput` drains before starting the transient state's `run`", () => {
  const lines: Array<string> = []
  const running = actor(
    shop(() => lines.push("charge")),
    {
      initial: { _tag: "cart", items: 1 },
      onOutput: (output) => {
        const line = formatOutput(output)
        lines.push(line)
        if (line === "track: pay") running.send({ _tag: "confirm" })
      },
    },
  )
  running.subscribe((state) => lines.push(`listener: ${state._tag}`))

  running.send({ _tag: "pay" })

  expect(lines).toEqual([
    "listener: cart",
    "listener: paying",
    "toast: Paying",
    "track: pay",
    "listener: paid",
  ])
})

test("a step that leaves the graph drops its outputs", () => {
  const lines: Array<string> = []
  const door = machine<{
    state: { _tag: "open" } | { _tag: "closed" }
    event: { _tag: "push" }
    output: { _tag: "toast"; message: string }
  }>()({
    initial: { _tag: "open" },
    states: {
      open: {
        to: [],
        // The cast stands in for JavaScript callers and `any` data.
        on: {
          push: ((_: unknown, __: unknown, emit: Emit<{ _tag: "toast"; message: string }>) => {
            emit({ _tag: "toast", message: "Closed" })
            return { _tag: "closed" }
          }) as never,
        },
      },
      closed: { to: [] },
    },
  })
  const running = actor(door, { onOutput: (out) => lines.push(`${out._tag}: ${out.message}`) })
  running.subscribe(() => {})

  expect(() => running.send({ _tag: "push" })).toThrow(IllegalTransition)
  expect(lines).toEqual([])
  expect(running.get()).toEqual({ _tag: "open" })
})

test("restoring, subscribing, `verify` and `can` run no outputs", () => {
  const lines: Array<string> = []
  const onOutput = (output: Parameters<typeof formatOutput>[0]) => lines.push(formatOutput(output))

  actor(cartMachine, { initial: { _tag: "cart", items: 2 }, onOutput }).subscribe(() => {})
  verify(cartMachine, { events: [{ _tag: "add" }, { _tag: "pay" }, { _tag: "confirm" }], depth: 3 })
  cartMachine.can({ _tag: "cart", items: 0 }, { _tag: "pay" })
  actor(cartMachine, { onOutput }).can({ _tag: "add" })

  expect(lines).toEqual([])
})

test("calling `emit` once its handler has returned throws", () => {
  let late: Emit<{ _tag: "late" }> | undefined
  const counter = machine<{
    state: { _tag: "count"; n: number }
    event: { _tag: "add" }
    output: { _tag: "late" }
  }>()({
    initial: { _tag: "count", n: 0 },
    states: {
      count: {
        to: [],
        on: {
          add: (state, _, emit) => {
            late = emit
            return { ...state, n: state.n + 1 }
          },
        },
      },
    },
  })

  counter.transition(counter.initial, { _tag: "add" })

  expect(() => late?.({ _tag: "late" })).toThrow("`emit` was called once its handler returned")
})

test("a throwing `onOutput` isolates sibling outputs, starts `run`, and surfaces the error", () => {
  const lines: Array<string> = []
  const toast = new Error("toast")
  const running = actor(
    shop(() => lines.push("charge")),
    {
      initial: { _tag: "cart", items: 1 },
      onOutput: (output) => {
        const line = formatOutput(output)
        if (line === "toast: Paying") throw toast
        lines.push(line)
      },
    },
  )
  running.subscribe(() => {})

  expect(() => running.send({ _tag: "pay" })).toThrow(toast)
  expect(lines).toEqual(["track: pay", "charge"])
  expect(running.get()).toEqual({ _tag: "paying", items: 1 })
})

test("an `onOutput` that throws during an activity's send is reported, not turned into the activity's failure", async () => {
  type Upload = { _tag: "uploading" } | { _tag: "done" } | { _tag: "failed" }
  const toast = new Error("toast")
  const upload = machine<{
    state: Upload
    event: { _tag: "finish" } | { _tag: "fail" }
    output: { _tag: "done" }
  }>()({
    initial: { _tag: "uploading" },
    states: {
      uploading: {
        to: ["done", "failed"],
        on: {
          finish: (_, __, emit) => {
            emit({ _tag: "done" })
            return { _tag: "done" }
          },
          fail: () => ({ _tag: "failed" }),
        },
        run: async (_, { send }) => {
          await Promise.resolve()
          send({ _tag: "finish" })
        },
        catch: () => ({ _tag: "fail" }),
      },
      done: { to: [] },
      failed: { to: [] },
    },
  })
  const reported: Array<() => void> = []
  vi.stubGlobal("queueMicrotask", (task: () => void) => reported.push(task))
  const running = actor(upload, {
    onOutput: () => {
      throw toast
    },
  })

  running.subscribe(() => {})
  await vi.waitFor(() => expect(reported).toHaveLength(1))

  expect(running.get()).toEqual({ _tag: "done" })
  expect(reported[0]).toThrow(toast)
})

test("`transition` returns typed output data directly without mocks", () => {
  expect(cartMachine.transition({ _tag: "cart", items: 1 }, { _tag: "pay" })).toEqual({
    _tag: "entered",
    state: { _tag: "paying", items: 1 },
    outputs: [
      { _tag: "toast", message: "Paying" },
      { _tag: "track", event: "pay" },
    ],
  })
})
