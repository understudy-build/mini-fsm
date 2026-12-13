import { expect, test } from "vitest"

import { actor, machine, StepLimit } from "../../src/index.ts"

// original/events/subscribers.md. Preserve a consistent snapshot during dispatch.
const selection = machine<{
  state: { _tag: "selected"; value: number }
  event: { _tag: "set"; value: number }
}>()({
  initial: { _tag: "selected", value: 0 },
  states: { selected: { to: [], on: { set: (_, { value }) => ({ _tag: "selected", value }) } } },
})
const set = (value: number) => ({ _tag: "set" as const, value })

test("Nested. Both observers see each selection in order with the matching current value", () => {
  const running = actor(selection)
  const seen: string[] = []
  running.subscribe(({ value }) => {
    seen.push(`A:${value}:${running.get().value}`)
    if (value === 1) running.send(set(2))
  })
  running.subscribe(({ value }) => seen.push(`B:${value}:${running.get().value}`))
  running.send(set(1))
  expect(seen).toEqual(["A:0:0", "B:0:0", "A:1:1", "B:1:1", "A:2:2", "B:2:2"])
})

test("Remove. A subscriber removed mid-step sees no further deliveries", () => {
  const running = actor(selection)
  const seen: number[] = []
  running.subscribe(({ value }) => {
    if (value === 1) remove()
  })
  const remove = running.subscribe(({ value }) => seen.push(value))
  running.send(set(1))
  running.send(set(2))
  expect(seen).toEqual([0])
})

test("Add. A subscription created during a step gets exactly one initial snapshot", () => {
  const running = actor(selection)
  const seen: number[] = []
  running.subscribe(({ value }) => {
    if (value === 1) running.subscribe((s) => seen.push(s.value))
  })
  running.send(set(1))
  running.send(set(2))
  expect(seen).toEqual([1, 2])
})

test("Throw. A subscriber failure propagates after commit and releases the queue", () => {
  const running = actor(selection)
  const seen: number[] = []
  running.subscribe(({ value }) => {
    if (value === 1) throw new Error("failed observer")
  })
  running.subscribe(({ value }) => seen.push(value))
  expect(() => running.send(set(1))).toThrow("failed observer")
  expect(running.get().value).toBe(1)
  running.send(set(2))
  expect(seen).toEqual([0, 1, 2])
})

// original/semantics/layout.md. The current mode feeds back into the measurement.
const toolbar = machine<{
  state: { _tag: "full" } | { _tag: "compact" }
  event: { _tag: "resize"; width: number }
}>()({
  initial: { _tag: "full" },
  states: {
    full: {
      to: ["compact"],
      on: { resize: (s, { width }) => (width < 160 ? { _tag: "compact" } : undefined) },
    },
    compact: {
      to: ["full"],
      on: { resize: (s, { width }) => (width >= 80 ? { _tag: "full" } : undefined) },
    },
  },
})

const header = () => {
  const running = actor(toolbar, { maxSteps: 4 })
  const modes: string[] = []
  const measure = (width: number) => running.send({ _tag: "resize", width })
  let size: number | undefined
  running.subscribe((s) => {
    modes.push(s._tag)
    if (size !== undefined) measure(size)
  })
  return {
    modes,
    resize: (width: number) => {
      size = width
      measure(width)
    },
  }
}

test.each([
  { name: "Wide", width: 160, modes: ["full"] },
  { name: "Narrow", width: 70, modes: ["full", "compact"] },
])("$name. Stop after the last mode change", ({ width, modes }) => {
  const view = header()
  view.resize(width)
  expect(view.modes).toEqual(modes)
})

test("Cycle. Report oscillation before the fifth measurement, then admit a new resize", () => {
  const view = header()
  expect(() => view.resize(120)).toThrow(new StepLimit(4, { state: "full", trigger: "resize" }))
  expect(view.modes).toEqual(["full", "compact", "full", "compact", "full"])
  view.resize(180)
  expect(view.modes.at(-1)).toBe("full")
})
