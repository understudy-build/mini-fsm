import { afterEach, expect, test, vi } from "vitest"

import { actor, machine, type Clock } from "../../src/index.ts"
import { verify } from "../../src/verify.ts"

afterEach(() => {
  vi.useRealTimers()
})

const createFakeClock = (startMs = 0) => {
  let now = startMs
  let nextId = 1
  const timers = new Map<number, { readonly due: number; readonly fn: () => void }>()
  const clock: Clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++
      timers.set(id, { due: now + ms, fn })
      return id
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number)
    },
  }
  const advance = (ms: number) => {
    const target = now + ms
    while (true) {
      let earliestId: number | undefined
      let earliestDue = Infinity
      for (const [id, entry] of timers) {
        if (entry.due <= target && entry.due < earliestDue) {
          earliestDue = entry.due
          earliestId = id
        }
      }
      if (earliestId === undefined) break
      const entry = timers.get(earliestId)!
      timers.delete(earliestId)
      now = entry.due
      entry.fn()
    }
    now = target
  }
  return { clock, advance, getNow: () => now }
}

// Corpus: original/hierarchy/exam.md
// Dual nested absolute `at` deadlines (30m exam + 5m listening), `SameTagPatch` shared answer
// updates across non-clique sections, overlay history preserving remaining listening time (fixing
// the Help replay bug where instructions reset listening to a full 5 minutes), and injectable Clock.
test("corpus `hierarchy/exam.md`: dual scoped `at` deadlines, injectable clock, overlay history, and `/verify`", () => {
  const MIN = 60_000
  type ReturnTo =
    | { readonly _tag: "reading" }
    | { readonly _tag: "listeningAudio"; readonly sectionRemainingMs: number }
    | { readonly _tag: "listeningQuestions"; readonly sectionRemainingMs: number }

  type Exam =
    | {
        readonly _tag: "reading"
        readonly examEndsAt: number
        readonly answers: Readonly<Record<string, string>>
      }
    | {
        readonly _tag: "listeningAudio"
        readonly examEndsAt: number
        readonly sectionEndsAt: number
        readonly answers: Readonly<Record<string, string>>
      }
    | {
        readonly _tag: "listeningQuestions"
        readonly examEndsAt: number
        readonly sectionEndsAt: number
        readonly answers: Readonly<Record<string, string>>
      }
    | {
        readonly _tag: "instructions"
        readonly examEndsAt: number
        readonly returnTo: ReturnTo
        readonly answers: Readonly<Record<string, string>>
      }
    | {
        readonly _tag: "submitted"
        readonly answers: Readonly<Record<string, string>>
      }

  type ExamEvent =
    | { readonly _tag: "enterListening"; readonly now: number }
    | { readonly _tag: "audioEnded" }
    | { readonly _tag: "openInstructions"; readonly now: number }
    | { readonly _tag: "closeInstructions"; readonly now: number }
    | { readonly _tag: "answer"; readonly q: string; readonly value: string }

  const examMachine = machine<{ state: Exam; event: ExamEvent }>()({
    initial: { _tag: "reading", examEndsAt: 30 * MIN, answers: {} },
    on: {
      answer: {
        from: ["reading", "listeningAudio", "listeningQuestions"],
        handle: (s, { q, value }) => ({ answers: { ...s.answers, [q]: value } }),
      },
    },
    after: {
      examDeadline: {
        from: ["reading", "listeningAudio", "listeningQuestions", "instructions"],
        at: (s) => s.examEndsAt,
        to: (s) => ({ _tag: "submitted", answers: s.answers }),
      },
      sectionDeadline: {
        from: ["listeningAudio", "listeningQuestions"],
        at: (s) => s.sectionEndsAt,
        to: (s) => ({ _tag: "reading", examEndsAt: s.examEndsAt, answers: s.answers }),
      },
    },
    states: {
      reading: {
        to: ["listeningAudio", "instructions", "submitted"],
        on: {
          enterListening: (s, { now }) => ({
            _tag: "listeningAudio",
            examEndsAt: s.examEndsAt,
            sectionEndsAt: now + 5 * MIN,
            answers: s.answers,
          }),
          openInstructions: (s) => ({
            _tag: "instructions",
            examEndsAt: s.examEndsAt,
            returnTo: { _tag: "reading" },
            answers: s.answers,
          }),
        },
      },
      listeningAudio: {
        to: ["listeningQuestions", "reading", "instructions", "submitted"],
        on: {
          audioEnded: (s) => ({
            _tag: "listeningQuestions",
            examEndsAt: s.examEndsAt,
            sectionEndsAt: s.sectionEndsAt,
            answers: s.answers,
          }),
          openInstructions: (s, { now }) => ({
            _tag: "instructions",
            examEndsAt: s.examEndsAt,
            returnTo: {
              _tag: "listeningAudio",
              sectionRemainingMs: Math.max(0, s.sectionEndsAt - now),
            },
            answers: s.answers,
          }),
        },
      },
      listeningQuestions: {
        to: ["reading", "instructions", "submitted"],
        on: {
          openInstructions: (s, { now }) => ({
            _tag: "instructions",
            examEndsAt: s.examEndsAt,
            returnTo: {
              _tag: "listeningQuestions",
              sectionRemainingMs: Math.max(0, s.sectionEndsAt - now),
            },
            answers: s.answers,
          }),
        },
      },
      instructions: {
        to: ["reading", "listeningAudio", "listeningQuestions", "submitted"],
        on: {
          closeInstructions: (s, { now }) =>
            s.returnTo._tag === "reading"
              ? { _tag: "reading", examEndsAt: s.examEndsAt, answers: s.answers }
              : {
                  _tag: s.returnTo._tag,
                  examEndsAt: s.examEndsAt,
                  sectionEndsAt: now + s.returnTo.sectionRemainingMs,
                  answers: s.answers,
                },
        },
      },
      submitted: { to: [] },
    },
  })

  // Replay Normal: enter listening at 4m, audio ends at 7m -> section ends at 9m.
  const c1 = createFakeClock(0)
  const a1 = actor(examMachine, { clock: c1.clock, start: true })
  c1.advance(4 * MIN)
  a1.send({ _tag: "enterListening", now: c1.getNow() })
  c1.advance(3 * MIN)
  a1.send("audioEnded")
  expect(a1.get()._tag).toBe("listeningQuestions")
  c1.advance(2 * MIN - 1)
  expect(a1.get()._tag).toBe("listeningQuestions")
  c1.advance(1)
  expect(a1.get()._tag).toBe("reading")
  a1.stop()

  // Replay Help (fixed): enter listening at 4m, open instructions 8m..9m -> only 1m left on resume (ends at 10m, NOT 14m!).
  const c2 = createFakeClock(0)
  const a2 = actor(examMachine, { clock: c2.clock, start: true })
  c2.advance(4 * MIN)
  a2.send({ _tag: "enterListening", now: c2.getNow() })
  c2.advance(4 * MIN)
  a2.send({ _tag: "openInstructions", now: c2.getNow() })
  expect(a2.get()._tag).toBe("instructions")
  c2.advance(1 * MIN)
  a2.send({ _tag: "closeInstructions", now: c2.getNow() })
  expect(a2.get()._tag).toBe("listeningAudio")
  c2.advance(1 * MIN)
  expect(a2.get()._tag).toBe("reading")
  a2.stop()

  // Replay Exam: enter listening at 27m, open instructions at 29m, advance to 30m -> submits under overlay!
  const c3 = createFakeClock(0)
  const a3 = actor(examMachine, { clock: c3.clock, start: true })
  a3.send({ _tag: "answer", q: "q1", value: "B" })
  c3.advance(27 * MIN)
  a3.send({ _tag: "enterListening", now: c3.getNow() })
  c3.advance(2 * MIN)
  a3.send({ _tag: "openInstructions", now: c3.getNow() })
  c3.advance(1 * MIN)
  expect(a3.get()).toEqual({ _tag: "submitted", answers: { q1: "B" } })
  a3.send({ _tag: "closeInstructions", now: c3.getNow() })
  expect(a3.get()._tag).toBe("submitted")
  a3.stop()

  // `/verify` explores both scoped `at` timers without wall-clock dependence and proves liveness!
  const report = verify(examMachine, {
    events: [
      { _tag: "enterListening", now: 4 * MIN },
      "audioEnded",
      { _tag: "openInstructions", now: 8 * MIN },
      { _tag: "closeInstructions", now: 8 * MIN },
    ],
    eventually: {
      "always reaches submitted": (s) => s._tag === "submitted",
    },
  })
  expect(report._tag).toBe("verified")
})

// Corpus: original/hierarchy/rehearsal.md
// Scoped `run` with `key: (s) => s.act` guarantees act-scoped audio bus & background are always
// allocated on direct jump from `stopped` AND swapped cleanly on cross-act rehearsal jumps.
test("corpus `hierarchy/rehearsal.md`: scoped `run` with `key` allocates and swaps act audio buses on direct cue jumps", () => {
  type Console =
    | { readonly _tag: "stopped" }
    | { readonly _tag: "running"; readonly act: number; readonly cue: number }

  type ConsoleEvent =
    | { readonly _tag: "startAct"; readonly act: number }
    | { readonly _tag: "nextCue" }
    | { readonly _tag: "rehearse"; readonly act: number; readonly cue: number }
    | { readonly _tag: "stop" }

  const log: Array<string> = []

  const consoleMachine = machine<{ state: Console; event: ConsoleEvent }>()({
    initial: { _tag: "stopped" },
    run: {
      actBus: {
        from: ["running"],
        key: (s) => s.act,
        start: (s, { signal }) => {
          log.push(`allocBus:act${s.act}`)
          log.push(`bg:act${s.act}`)
          signal.addEventListener("abort", () => log.push(`releaseBus:act${s.act}`))
        },
      },
      cuePlay: {
        from: ["running"],
        key: (s) => `${s.act}:${s.cue}`,
        start: (s) => {
          log.push(`cue:act${s.act}:cue${s.cue}`)
        },
      },
    },
    states: {
      stopped: {
        to: ["running"],
        on: {
          startAct: (_, { act }) => ({ _tag: "running", act, cue: 1 }),
          rehearse: (_, { act, cue }) => ({ _tag: "running", act, cue }),
        },
      },
      running: {
        to: ["stopped"],
        on: {
          nextCue: (s) =>
            s.cue < 2
              ? { _tag: "running", act: s.act, cue: s.cue + 1 }
              : { _tag: "running", act: s.act + 1, cue: 1 },
          rehearse: (_, { act, cue }) => ({ _tag: "running", act, cue }),
          stop: () => ({ _tag: "stopped" }),
        },
      },
    },
  })

  // Replay Jump: direct jump from stopped to act 2 cue 3 allocates act 2 bus & bg before cue!
  const a1 = actor(consoleMachine, { start: true })
  a1.send({ _tag: "rehearse", act: 2, cue: 3 })
  expect(log).toEqual(["allocBus:act2", "bg:act2", "cue:act2:cue3"])
  a1.send("stop")
  expect(log.at(-1)).toBe("releaseBus:act2")
  a1.stop()

  // Replay Cross: start act 1, jump directly to act 2 cue 3 -> releases act 1 bus, allocates act 2!
  log.length = 0
  const a2 = actor(consoleMachine, { start: true })
  a2.send({ _tag: "startAct", act: 1 })
  a2.send("nextCue") // same act -> keeps act1 bus!
  a2.send({ _tag: "rehearse", act: 2, cue: 3 })
  a2.send("stop")
  expect(log).toEqual([
    "allocBus:act1",
    "bg:act1",
    "cue:act1:cue1",
    "cue:act1:cue2",
    "releaseBus:act1",
    "allocBus:act2",
    "bg:act2",
    "cue:act2:cue3",
    "releaseBus:act2",
  ])
  a2.stop()
})

// Corpus: original/hierarchy/escape.md
// Multi-rule layered scoped `on` + `actor.send()` returning `Step` for DOM key consumption.
test("corpus `hierarchy/escape.md`: layered scoped `on` rules and `send()` returning `Step`", () => {
  type Editor =
    | { readonly _tag: "sheet"; readonly selected: boolean; readonly value: string }
    | { readonly _tag: "editing"; readonly saved: string; readonly draft: string }
    | {
        readonly _tag: "picker"
        readonly saved: string
        readonly draft: string
        readonly hasMatch: boolean
      }
    | {
        readonly _tag: "help"
        readonly saved: string
        readonly draft: string
        readonly hasMatch: boolean
      }

  type EditorEvent =
    | { readonly _tag: "edit" }
    | { readonly _tag: "openPicker"; readonly hasMatch: boolean }
    | { readonly _tag: "openHelp" }
    | { readonly _tag: "commit" }
    | { readonly _tag: "escape" }

  const editorMachine = machine<{ state: Editor; event: EditorEvent }>()({
    initial: { _tag: "sheet", selected: true, value: "10" },
    on: {
      escape: (rule) => [
        rule({
          from: ["help"],
          handle: (s) => ({
            _tag: "picker",
            saved: s.saved,
            draft: s.draft,
            hasMatch: s.hasMatch,
          }),
        }),
        rule({
          from: ["picker"],
          handle: (s) =>
            s.hasMatch
              ? { _tag: "editing", saved: s.saved, draft: s.draft }
              : { _tag: "sheet", selected: true, value: s.saved },
        }),
        rule({
          from: ["editing"],
          handle: (s) => ({ _tag: "sheet", selected: true, value: s.saved }),
        }),
        rule({
          from: ["sheet"],
          handle: (s) =>
            s.selected ? { _tag: "sheet", selected: false, value: s.value } : undefined,
        }),
      ],
    },
    states: {
      sheet: {
        to: ["editing"],
        on: { edit: (s) => ({ _tag: "editing", saved: s.value, draft: `${s.value}+1` }) },
      },
      editing: {
        to: ["picker", "sheet"],
        on: {
          openPicker: (s, { hasMatch }) => ({
            _tag: "picker",
            saved: s.saved,
            draft: s.draft,
            hasMatch,
          }),
          commit: (s) => ({ _tag: "sheet", selected: true, value: s.draft }),
        },
      },
      picker: {
        to: ["help", "editing", "sheet"],
        on: {
          openHelp: (s) => ({
            _tag: "help",
            saved: s.saved,
            draft: s.draft,
            hasMatch: s.hasMatch,
          }),
        },
      },
      help: { to: ["picker"] },
    },
  })

  // Replay Unwind
  const a = actor(editorMachine)
  a.send("edit")
  a.send({ _tag: "openPicker", hasMatch: true })
  a.send("openHelp")
  expect(a.send("escape")._tag).toBe("entered")
  expect(a.get()._tag).toBe("picker")
  expect(a.send("escape")._tag).toBe("entered")
  expect(a.get()._tag).toBe("editing")
  expect(a.send("escape")._tag).toBe("entered")
  expect(a.get()).toEqual({ _tag: "sheet", selected: true, value: "10" })
  // Replay Sheet: clears selection, then a second Escape refuses (so browser can handle it).
  expect(a.send("escape")._tag).toBe("stayed")
  expect(a.get()).toEqual({ _tag: "sheet", selected: false, value: "10" })
  expect(a.send("escape")._tag).toBe("refused")

  // Replay Empty: empty picker unwinds both picker and editor in one key.
  a.send("edit")
  a.send({ _tag: "openPicker", hasMatch: false })
  a.send("escape")
  expect(a.get()).toEqual({ _tag: "sheet", selected: true, value: "10" })
})

// Corpus: original/time/auction.md
// Dynamic `at: (s) => s.endsAt` automatically reschedules when bids extend the deadline (no manual
// `key` needed!) and clamps overdue deadlines to 0ms on late fire / late reload without RangeError.
test("corpus `time/auction.md`: dynamic `at` deadline extension reschedules automatically and clamps overdue reload", () => {
  type Auction =
    | {
        readonly _tag: "open"
        readonly highest: number
        readonly leader: string
        readonly endsAt: number
      }
    | { readonly _tag: "closed"; readonly highest: number; readonly leader: string }

  type AuctionEvent = {
    readonly _tag: "bid"
    readonly bidder: string
    readonly amount: number
    readonly now: number
  }

  const auctionMachine = machine<{ state: Auction; event: AuctionEvent }>()({
    initial: { _tag: "open", highest: 100, leader: "none", endsAt: 60_000 },
    states: {
      open: {
        to: ["closed"],
        on: {
          bid: (s, { bidder, amount, now }) => {
            if (now >= s.endsAt || amount <= s.highest) return s
            const endsAt = s.endsAt - now < 10_000 ? now + 10_000 : s.endsAt
            return { _tag: "open", highest: amount, leader: bidder, endsAt }
          },
        },
        after: {
          at: (s) => s.endsAt,
          to: (s) => ({ _tag: "closed", highest: s.highest, leader: s.leader }),
        },
      },
      closed: { to: [] },
    },
  })

  // Replay Extend: bid 110 at t=56s extends deadline to 66s; timer must NOT close at 60s!
  const fake = createFakeClock(0)
  const running = actor(auctionMachine, { clock: fake.clock, start: true })
  fake.advance(56_000)
  running.send({ _tag: "bid", bidder: "A", amount: 110, now: fake.getNow() })
  expect(running.get()).toEqual({ _tag: "open", highest: 110, leader: "A", endsAt: 66_000 })

  fake.advance(4_000) // t=60s: stays open!
  expect(running.get()._tag).toBe("open")

  fake.advance(4_000) // t=64s: bid 120 extends to 74s!
  running.send({ _tag: "bid", bidder: "B", amount: 120, now: fake.getNow() })
  expect(running.get()).toEqual({ _tag: "open", highest: 120, leader: "B", endsAt: 74_000 })

  fake.advance(9_999)
  expect(running.get()._tag).toBe("open")
  fake.advance(1)
  expect(running.get()).toEqual({ _tag: "closed", highest: 120, leader: "B" })
  running.stop()

  // Overdue restored auction (`now > endsAt`) clamps to 0ms instead of throwing RangeError!
  const late = createFakeClock(100_000)
  const restored = actor(auctionMachine, {
    clock: late.clock,
    initial: { _tag: "open", highest: 110, leader: "A", endsAt: 66_000 },
    start: true,
  })
  late.advance(0)
  expect(restored.get()).toEqual({ _tag: "closed", highest: 110, leader: "A" })
  restored.stop()
})

// Corpus: original/time/climate.md & widget/minimize.md
// Orthogonal dual timers (per-state + top-level scoped) + `SameTagPatch` + `/verify`.
test("corpus `time/climate.md` & `widget/minimize.md`: orthogonal dual timers across state transitions", () => {
  // 1. time/climate.md
  type Climate =
    | {
        readonly _tag: "fanOff"
        readonly temp?: number
        readonly stale: boolean
        readonly seq: number
      }
    | {
        readonly _tag: "fanOn"
        readonly startedAt: number
        readonly temp: number
        readonly stale: boolean
        readonly seq: number
      }

  type ClimateEvent = { readonly _tag: "sample"; readonly temp: number; readonly now: number }

  const climateMachine = machine<{ state: Climate; event: ClimateEvent }>()({
    initial: { _tag: "fanOff", stale: false, seq: 0 },
    after: {
      staleWatchdog: {
        from: "*",
        ms: 90_000,
        key: (s) => s.seq,
        when: (s) => !s.stale,
        to: () => ({ stale: true }),
      },
    },
    states: {
      fanOff: {
        to: ["fanOn"],
        on: {
          sample: (s, { temp, now }) =>
            temp >= 28
              ? { _tag: "fanOn", startedAt: now, temp, stale: false, seq: s.seq + 1 }
              : { _tag: "fanOff", temp, stale: false, seq: s.seq + 1 },
        },
      },
      fanOn: {
        to: ["fanOff"],
        on: {
          sample: (s, { temp, now }) =>
            temp <= 24 && now - s.startedAt >= 60_000
              ? { _tag: "fanOff", temp, stale: false, seq: s.seq + 1 }
              : { _tag: "fanOn", startedAt: s.startedAt, temp, stale: false, seq: s.seq + 1 },
        },
      },
    },
  })

  const fc = createFakeClock(0)
  const fan = actor(climateMachine, { clock: fc.clock, start: true })
  fan.send({ _tag: "sample", temp: 29, now: 0 })
  expect(fan.get()._tag).toBe("fanOn")
  fc.advance(90_000)
  // Silence replay: 90s marks stale while fan remains on!
  expect(fan.get()).toMatchObject({ _tag: "fanOn", stale: true })
  fan.send({ _tag: "sample", temp: 24, now: 90_000 })
  expect(fan.get()).toMatchObject({ _tag: "fanOff", stale: false })
  fan.stop()

  // 2. widget/minimize.md: 500ms minimize deadline + sliding 1000ms restore deadline spanning states!
  type Panel =
    | { readonly _tag: "expanded" }
    | { readonly _tag: "pendingMinimize"; readonly restoreAt: number }
    | { readonly _tag: "scrollMinimized"; readonly restoreAt: number }

  const panelMachine = machine<{
    state: Panel
    event: { readonly _tag: "scrollDown"; readonly now: number }
  }>()({
    initial: { _tag: "expanded" },
    after: {
      restoreDeadline: {
        from: ["pendingMinimize", "scrollMinimized"],
        at: (s) => s.restoreAt,
        to: () => ({ _tag: "expanded" }),
      },
    },
    states: {
      expanded: {
        to: ["pendingMinimize"],
        on: { scrollDown: (_, { now }) => ({ _tag: "pendingMinimize", restoreAt: now + 1_000 }) },
      },
      pendingMinimize: {
        to: ["scrollMinimized", "expanded"],
        on: { scrollDown: (_, { now }) => ({ _tag: "pendingMinimize", restoreAt: now + 1_000 }) },
        after: {
          ms: 500,
          to: (s) => ({ _tag: "scrollMinimized", restoreAt: s.restoreAt }),
        },
      },
      scrollMinimized: {
        to: ["expanded"],
        on: { scrollDown: (_, { now }) => ({ _tag: "scrollMinimized", restoreAt: now + 1_000 }) },
      },
    },
  })

  const pc = createFakeClock(0)
  const panel = actor(panelMachine, { clock: pc.clock, start: true })
  panel.send({ _tag: "scrollDown", now: 0 })
  pc.advance(500)
  expect(panel.get()).toEqual({ _tag: "scrollMinimized", restoreAt: 1_000 })
  pc.advance(499)
  expect(panel.get()._tag).toBe("scrollMinimized")
  pc.advance(1)
  expect(panel.get()).toEqual({ _tag: "expanded" })
  panel.stop()
})
