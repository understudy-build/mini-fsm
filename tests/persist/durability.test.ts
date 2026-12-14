// @vitest-environment happy-dom
import { afterEach, expect, test } from "vitest"
import { z } from "zod"

import { actor, machine } from "../../src/index.ts"
import { createPersister, IncompatibleSnapshot, type Discard } from "../../src/persist.ts"

afterEach(() => {
  localStorage.clear()
})

// original/durability/units.md. Both releases use the very same field and state tag.
// An integer alone cannot distinguish seconds from milliseconds.
const Position = z.object({ _tag: z.literal("paused"), position: z.int().nonnegative() })
const recorder = (duration: number) =>
  machine<{
    state: z.output<typeof Position> | { _tag: "playing"; position: number } | { _tag: "finished" }
    event: { _tag: "pause"; position: number } | { _tag: "resume" }
  }>()({
    initial: { _tag: "playing", position: 0 },
    states: {
      playing: {
        to: ["paused"],
        on: { pause: (_, { position }) => ({ _tag: "paused", position }) },
      },
      paused: {
        to: ["playing", "finished"],
        on: {
          resume: ({ position }) =>
            position < duration ? { _tag: "playing", position } : { _tag: "finished" },
        },
      },
      finished: { to: [] },
    },
  })
const originalRecorder = recorder(120)
const currentRecorder = recorder(120_000)
const seconds = Position.extend({ position: z.int().min(0).max(120) })
const milliseconds = Position.extend({ position: z.int().min(0).max(120_000) })
const persist = createPersister("local")
const oldRecorder = () =>
  actor(originalRecorder, { slot: persist("position", { version: 1, schema: seconds }) })
const newRecorder = () =>
  actor(currentRecorder, {
    slot: persist("position", {
      version: 2,
      schema: milliseconds,
      migrate: {
        1: seconds.transform((saved) => ({ ...saved, position: saved.position * 1_000 })),
      },
    }),
  })

test.each([
  { name: "Same", reopen: oldRecorder, position: 40 },
  { name: "Upgrade", reopen: newRecorder, position: 40_000 },
])("$name: resume at 40 seconds without writing on load", ({ reopen, position }) => {
  oldRecorder().send({ _tag: "pause", position: 40 })
  const before = localStorage.getItem("position")
  const player = reopen()
  expect(localStorage.getItem("position")).toBe(before)
  player.send("resume")
  expect(player.get()).toEqual({ _tag: "playing", position })
})

test("Downgrade: an old release cannot load or overwrite a position in milliseconds", () => {
  const stale = oldRecorder()
  newRecorder().send({ _tag: "pause", position: 40_000 })
  expect(oldRecorder).toThrow(IncompatibleSnapshot)
  stale.send({ _tag: "pause", position: 41 })
  expect(newRecorder().get()).toEqual({ _tag: "paused", position: 40_000 })
})

test("Round trip: commit once in milliseconds and resume at the same position", () => {
  oldRecorder().send({ _tag: "pause", position: 40 })
  const upgraded = newRecorder()
  upgraded.send("resume")
  const playing = upgraded.get()
  if (playing._tag !== "playing") throw new Error("expected playback")
  upgraded.send({ _tag: "pause", position: playing.position })
  expect(JSON.parse(localStorage.getItem("position")!)).toEqual({
    version: 2,
    state: { _tag: "paused", position: 40_000 },
  })
  expect(newRecorder().get()).toEqual({ _tag: "paused", position: 40_000 })
})

// original/durability/upgrade.md. Replace the stored program counter with a named step.
// Resuming just before issue now requires the extra review, never a skipped review.
const Index = z.object({ _tag: z.literal("open"), index: z.int().min(0).max(2) })
const original = machine<{
  state: z.output<typeof Index> | { _tag: "complete" }
  event: { _tag: "advance" }
}>()({
  initial: { _tag: "open", index: 0 },
  states: {
    open: {
      to: ["complete"],
      on: {
        advance: (state) =>
          state.index === 2 ? { _tag: "complete" } : { ...state, index: state.index + 1 },
      },
    },
    complete: { to: [] },
  },
})
const Step = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("check") }),
  z.object({ _tag: z.literal("review") }),
  z.object({ _tag: z.literal("secondReview") }),
  z.object({ _tag: z.literal("issue") }),
])
const application = machine<{
  state: z.output<typeof Step> | { _tag: "complete" }
  event: { _tag: "advance" }
}>()({
  initial: { _tag: "check" },
  states: {
    check: { to: ["review"], on: { advance: () => ({ _tag: "review" }) } },
    review: { to: ["secondReview"], on: { advance: () => ({ _tag: "secondReview" }) } },
    secondReview: { to: ["issue"], on: { advance: () => ({ _tag: "issue" }) } },
    issue: { to: ["complete"], on: { advance: () => ({ _tag: "complete" }) } },
    complete: { to: [] },
  },
})
const oldWorker = () => actor(original, { slot: persist("grant", Index) })
const newWorker = () =>
  actor(application, {
    slot: persist("grant", {
      version: 1,
      schema: Step,
      migrate: {
        0: Index.transform(({ index }) => ({
          _tag: (["check", "review", "secondReview"] as const)[index]!,
        })),
      },
    }),
  })

test("New: run both reviews before issuing", () => {
  const current = newWorker()
  const history: string[] = []
  current.subscribe((state) => history.push(state._tag))
  current.send("advance")
  current.send("advance")
  current.send("advance")
  current.send("advance")
  expect(history).toEqual(["check", "review", "secondReview", "issue", "complete"])
  expect(localStorage.getItem("grant")).toBeNull()
})

test("Upgrade: add a review and protect the new checkpoint from the old worker", () => {
  const prior = oldWorker()
  prior.send("advance")
  prior.send("advance")
  const current = newWorker()
  expect(current.get()).toEqual({ _tag: "secondReview" })
  current.send("advance")
  prior.send("advance")
  expect(newWorker().get()).toEqual({ _tag: "issue" })
})

test.each([
  { name: "Mixed", saved: "secondReview" },
  { name: "Rollback", saved: "issue" },
])("$name: an old worker cannot issue or forget the $saved step", ({ saved }) => {
  const current = newWorker()
  current.send("advance")
  current.send("advance")
  if (saved === "issue") current.send("advance")
  expect(oldWorker).toThrow(IncompatibleSnapshot)
  expect(newWorker().get()).toEqual({ _tag: saved })
})

test("reject malformed old inputs and out-of-range migration results without losing the source", () => {
  const failures: Discard[] = []
  const slot = createPersister("local", { onDiscard: (_, reason) => failures.push(reason) })(
    "position",
    {
      version: 2,
      schema: milliseconds,
      migrate: {
        1: Position.transform((saved) => ({ ...saved, position: saved.position * 1_000 })),
      },
    },
  )
  for (const position of ["40", 121]) {
    const saved = JSON.stringify({ version: 1, state: { _tag: "paused", position } })
    localStorage.setItem("position", saved)
    expect(() => actor(currentRecorder, { slot })).toThrow(IncompatibleSnapshot)
    expect(failures.at(-1)).toMatchObject({
      _tag: "migration",
      from: 1,
      issues: [{ path: ["position"] }],
    })
    expect(localStorage.getItem("position")).toBe(saved)
  }
})

test("a throwing migration retains the original error and blocks initial work", () => {
  const error = new Error("recording not found")
  const slot = persist("position", {
    version: 2,
    schema: milliseconds,
    migrate: {
      1: {
        "~standard": {
          version: 1,
          vendor: "test",
          validate: () => {
            throw error
          },
        },
      },
    },
  })
  oldRecorder().send({ _tag: "pause", position: 40 })
  expect(() => actor(currentRecorder, { slot })).toThrow(
    expect.objectContaining({
      _tag: "IncompatibleSnapshot",
      key: "position",
      version: 2,
      reason: { _tag: "migration", from: 1, error },
      cause: error,
    }),
  )
  expect(oldRecorder().get()).toEqual({ _tag: "paused", position: 40 })
})
