import { expect, test } from "vitest"

import { machine } from "../../src/index.ts"
import { replay } from "../../src/verify.ts"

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

type Status = { _tag: "idle" } | { _tag: "running" }
const session = machine<{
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

test("a refused step can emit in the middle of a replay, and ignored events stay in its log", () => {
  const result = replay(session, ["stop", "start", "start", "stop"])
  expect(result).toMatchObject({
    _tag: "replayed",
    state: session.initial,
    outputs: [{ _tag: "busy" }],
  })
  if (result._tag !== "replayed") return
  expect(result.records.map(({ step }) => step._tag)).toEqual([
    "ignored",
    "entered",
    "refused",
    "entered",
  ])
  expect(replay(session, result.records)).toEqual(result)
})

test("Replay rows with undefined expectations behave like omitted fields", () => {
  expect(
    replay(session, [
      {
        trigger: { _tag: "event", event: { _tag: "start" } },
        prev: undefined,
        state: undefined,
        step: undefined,
      },
    ]),
  ).toMatchObject({ _tag: "replayed", state: { _tag: "running" } })
})
