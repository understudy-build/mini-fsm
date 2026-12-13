import { expect, test } from "vitest"

import { manualClock, replay, verify } from "../../src/verify.ts"
import { actor, ActorStopped, withWork, work, type StateOf } from "../../src/work.ts"

const machine = withWork({ work })

// original/hierarchy/exam.md. Instructions overlay the section. They never own its time.
const minute = 60_000
type Section =
  | { _tag: "reading" }
  | { _tag: "listening"; screen: "audio" | "questions" }
  | { _tag: "next" }

const exam = machine<{
  state: { _tag: "exam"; section: Section; help: boolean } | { _tag: "submitted" }
  event: { _tag: "listen" } | { _tag: "finishAudio" } | { _tag: "help" }
  internal: { _tag: "finishSection" } | { _tag: "submit" }
}>()({
  initial: { _tag: "exam", section: { _tag: "reading" }, help: false },
  states: {
    exam: {
      to: ["submitted"],
      on: {
        help: (s) => ({ ...s, help: !s.help }),
        listen: (s) =>
          s.section._tag === "reading"
            ? { ...s, section: { _tag: "listening", screen: "audio" } }
            : undefined,
        finishAudio: (s) =>
          s.section._tag === "listening"
            ? { ...s, section: { ...s.section, screen: "questions" } }
            : undefined,
        finishSection: (s) => ({ ...s, section: { _tag: "next" } }),
        submit: () => ({ _tag: "submitted" }),
      },
    },
    submitted: { to: [] },
  },
  work: (s, { after }) => {
    if (s._tag !== "exam") return
    after("exam", { ms: 30 * minute, event: "submit" })
    if (s.section._tag === "listening")
      after("listening", { ms: 5 * minute, event: "finishSection" })
  },
})

test("Normal. Changing screens retains both original deadlines", () => {
  const clock = manualClock()
  const session = actor(exam, { clock }).start()
  clock.advance(4 * minute)
  session.send("listen")
  clock.advance(3 * minute)
  session.send("finishAudio")
  expect(clock.pending).toBe(2)
  clock.advance(2 * minute - 1)
  expect(session.get()).toMatchObject({ section: { screen: "questions" } })
  clock.advance(1)
  expect(session.get()).toMatchObject({ section: { _tag: "next" } })
  expect(clock.pending).toBe(1)
  session.stop()
  expect(clock.pending).toBe(0)
})

test("Help. Closing instructions cannot grant five extra minutes", () => {
  const clock = manualClock()
  const session = actor(exam, { clock }).start()
  clock.advance(4 * minute)
  session.send("listen")
  clock.advance(4 * minute)
  session.send("help")
  clock.advance(minute)
  session.send("help")
  expect(session.get()).toEqual({ _tag: "exam", section: { _tag: "next" }, help: false })
  session.stop()
})

test("Exam. Submission wins under the overlay and expires the section", async () => {
  const clock = manualClock()
  const session = actor(exam, { clock }).start()
  const submitted = session.waitFor("submitted")
  clock.advance(27 * minute)
  session.send("listen")
  clock.advance(2 * minute)
  session.send("help")
  clock.advance(minute)
  expect(clock.pending).toBe(0)
  expect(await submitted).toEqual({ _tag: "submitted" })
  expect(await session.waitFor("submitted")).toBe(session.get())
  expect(session.can("help")).toBe(false)
  const pending = session.waitFor("exam")
  session.stop()
  await expect(pending).rejects.toBeInstanceOf(ActorStopped)
})

test("The verifier explores both keyed alarms without starting an actor", () => {
  const report = verify(exam, {
    events: ["listen", "finishAudio", "help"],
    invariants: {
      "never leave listening": (s) => s._tag === "submitted" || s.section._tag !== "next",
    },
  })
  expect(report._tag).toBe("broken")
  if (report._tag !== "broken") throw new Error("Expected a witness")
  expect(report.trace.map(({ trigger }) => trigger)).toEqual([
    { _tag: "event", event: { _tag: "listen" } },
    { _tag: "event", event: { _tag: "finishSection" } },
  ])
  expect(replay(exam, report)).toMatchObject({
    _tag: "replayed",
    state: { section: { _tag: "next" } },
  })
})

// original/time/auction.md. Keep the deadline in the snapshot across reconnects.
type Lot = { highest: number; leader?: string; closes: number }
const auction = machine<{
  state: ({ _tag: "open" } | { _tag: "closed" }) & Lot
  event: { _tag: "bid"; amount: number; bidder: string; time: number }
  internal: { _tag: "close" }
}>()({
  initial: { _tag: "open", highest: 100, closes: 60 },
  states: {
    open: {
      to: ["closed"],
      on: {
        bid: (s, { amount, bidder, time }) =>
          time >= s.closes || amount <= s.highest
            ? undefined
            : { ...s, highest: amount, leader: bidder, closes: Math.max(s.closes, time + 10) },
        close: (s) => ({ ...s, _tag: "closed" }),
      },
    },
    closed: { to: [] },
  },
  work: (s, { after }) => {
    if (s._tag === "open") after("close", { at: s.closes * 1_000, event: "close" })
  },
})

const bid = (time: number, { amount = 110, bidder = "A" } = {}) => ({
  _tag: "bid" as const,
  amount,
  bidder,
  time,
})

test("Extend. Moving an absolute deadline replaces it, restoring keeps the remaining time", () => {
  const clock = manualClock(56_000)
  let saved: StateOf<typeof auction> | undefined
  const slot = {
    load: () => saved,
    save: (state: StateOf<typeof auction>) => {
      saved = state
    },
  }
  const first = actor(auction, { clock, slot }).start()
  first.send(bid(56))
  clock.advance(5_000)
  expect(first.get()).toMatchObject({ _tag: "open", closes: 66 })
  first.stop()
  const second = actor(auction, { clock, slot }).start()
  clock.advance(3_000)
  second.send(bid(64, { amount: 120, bidder: "B" }))
  clock.advance(9_999)
  expect(second.get()).toMatchObject({ _tag: "open", closes: 74 })
  clock.advance(1)
  expect(second.get()).toEqual({ _tag: "closed", highest: 120, leader: "B", closes: 74 })
})

test("Tie. Equal bids leave the first bidder in the lead", () => {
  const result = replay(auction, [bid(20), bid(20, { bidder: "B" })])
  expect(result).toMatchObject({
    _tag: "replayed",
    state: { leader: "A", highest: 110, closes: 60 },
  })
})

test("Edge. An overdue actor rejects a bid before the queued clock callback", () => {
  const clock = manualClock(60_000)
  const running = actor(auction, { clock }).start()
  expect(running.can(bid(60))).toBe(false)
  running.send(bid(60))
  clock.advance(0)
  expect(running.get()).toEqual({ _tag: "closed", highest: 100, closes: 60 })
})
