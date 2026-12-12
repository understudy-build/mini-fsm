// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest"
import { z } from "zod"

import { actor, ActorStopped, machine, StepLimitExceeded } from "../../src/index.ts"
import { clear, createPersister, skip, type Discard, type Storage } from "../../src/persist.ts"
import { verify } from "../../src/verify.ts"

afterEach(() => {
  localStorage.clear()
  vi.useRealTimers()
})

// Corpus: original/semantics/broadcast.md
// Throwing cleanup on resource 1 MUST NOT skip teardown of resources 2 & 3, and non-AbortError
// post-abort cleanup errors in `run` surface to `onError` instead of being silently swallowed.
test("corpus `semantics/broadcast.md`: fault-isolated reverse teardown and post-abort cleanup error reporting", async () => {
  type Cap = { readonly _tag: "live" } | { readonly _tag: "closed" }
  const log: Array<string> = []
  const asyncErrors: Array<unknown> = []

  const captionMachine = machine<{ state: Cap; event: { readonly _tag: "end" } }>()({
    initial: { _tag: "live" },
    run: {
      subscription: {
        from: ["live"],
        start: (_, { signal }) => {
          signal.addEventListener("abort", () => {
            log.push("detach-sub")
          })
        },
      },
      lineTimer: {
        from: ["live"],
        start: (_, { signal }) => {
          signal.addEventListener("abort", () => {
            log.push("stop-timer")
            throw new Error("timer stop failed")
          })
        },
      },
      projector: {
        from: ["live"],
        start: async (_, { signal }) => {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()))
          log.push("close-projector")
          throw new Error("projector close failed")
        },
      },
    },
    states: {
      live: { to: ["closed"], on: { end: () => ({ _tag: "closed" }) } },
      closed: { to: [] },
    },
  })

  const running = actor(captionMachine, {
    start: true,
    onError: (err) => asyncErrors.push(err),
  })

  // Ending session runs reverse teardown: projector aborts, lineTimer throws, subscription STILL detaches!
  expect(() => running.send("end")).toThrow("timer stop failed")
  expect(running.get()).toEqual({ _tag: "closed" })
  await vi.waitFor(() => {
    expect(asyncErrors).toEqual([new Error("projector close failed")])
  })
  expect(log).toEqual(["stop-timer", "detach-sub", "close-projector"])
  running.stop()
})

// Corpus: original/events/subscribers.md & original/semantics/scoreboard.md
// Snapshotted listeners prevent double-call on re-entrant `subscribe`, initial `subscribe` re-entrancy
// sees `subscribed: true`, and `stop()` inside listener 1 halts listener 2 immediately.
test("corpus `events/subscribers.md` & `semantics/scoreboard.md`: listener snapshot, re-entrant subscribe, and stop mid-dispatch", () => {
  type Score = { readonly _tag: "live"; readonly total: number }
  type ScoreEvent = { readonly _tag: "score"; readonly total: number }

  const scoreMachine = machine<{ state: Score; event: ScoreEvent }>()({
    initial: { _tag: "live", total: 9 },
    states: {
      live: {
        to: [],
        on: { score: (_, { total }) => ({ _tag: "live", total }) },
      },
    },
  })

  // 1. Re-entrant `subscribe` during notification receives the state ONCE (never twice!).
  const a1 = actor(scoreMachine)
  const lateSeen: Array<number> = []
  a1.subscribe((s) => {
    if (s.total === 10) {
      a1.subscribe((s2) => lateSeen.push(s2.total))
    }
  })
  a1.send({ _tag: "score", total: 10 })
  expect(lateSeen).toEqual([10])

  // 2. Judge calling `stop()` at total >= 11 halts downstream listeners and ignores subsequent 12.
  const a2 = actor(scoreMachine)
  const board: Array<number> = []
  const archive: Array<number> = []
  a2.subscribe((s) => {
    if (s.total >= 11) a2.stop()
  })
  a2.subscribe((s) => board.push(s.total))
  a2.subscribe((s) => archive.push(s.total))

  a2.send({ _tag: "score", total: 10 })
  expect(board).toEqual([9, 10])
  expect(archive).toEqual([9, 10])

  a2.send({ _tag: "score", total: 11 })
  expect(a2.stopped).toBe(true)
  expect(board).toEqual([9, 10])
  expect(archive).toEqual([9, 10])
  expect(a2.send({ _tag: "score", total: 12 })).toEqual({ _tag: "ignored" })

  // 3. Initial `subscribe` callback synchronously sending an event sees `subscribed: true` on `onOutput`.
  const metas: Array<boolean> = []
  const bootMachine = machine<{
    state: { readonly _tag: "idle" } | { readonly _tag: "booted" }
    event: { readonly _tag: "boot" }
    output: { readonly _tag: "ready" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: {
        to: ["booted"],
        on: {
          boot: (_, __, emit) => {
            emit({ _tag: "ready" })
            return { _tag: "booted" }
          },
        },
      },
      booted: { to: [] },
    },
  })
  const boot = actor(bootMachine, { onOutput: (_, meta) => metas.push(meta.subscribed) })
  const seenBoot: Array<string> = []
  boot.subscribe((s) => {
    seenBoot.push(s._tag)
    if (s._tag === "idle") boot.send("boot")
  })
  expect(seenBoot).toEqual(["idle", "booted"])
  expect(metas).toEqual([true])
})

// Corpus: original/semantics/layout.md, original/parallel/kitchen.md, controls/enrollment.md
// 1. Runaway sync drain throws `StepLimitExceeded`, and `verify` `eventually` catches livelocks.
// 2. `always` eliminates missed readiness checks (kitchen.md).
// 3. True tag-reachability `stuck` catches trapped states despite benign same-tag events (enrollment.md).
test("corpus `semantics/layout.md`, `parallel/kitchen.md`, & `controls/enrollment.md`: cycle guards, `always`, `eventually`, and tag-escape `stuck`", () => {
  // 1. layout.md: full <-> compact oscillation
  type Toolbar =
    | { readonly _tag: "full" }
    | { readonly _tag: "compact" }
    | { readonly _tag: "settled" }
  const oscillating = machine<{
    state: Toolbar
    event: { readonly _tag: "measure"; readonly width: number }
  }>()({
    initial: { _tag: "full" },
    states: {
      full: {
        to: ["compact", "settled"],
        on: {
          measure: (_, { width }) => (width < 160 ? { _tag: "compact" } : { _tag: "settled" }),
        },
      },
      compact: {
        to: ["full", "settled"],
        on: {
          measure: (_, { width }) => (width >= 80 ? { _tag: "full" } : { _tag: "settled" }),
        },
      },
      settled: { to: [] },
    },
  })

  // Runtime sync oscillation throws StepLimitExceeded instead of hanging!
  const oscActor = actor(oscillating)
  let armed = false
  oscActor.subscribe((s) => {
    if (!armed) return
    if (s._tag === "compact" || s._tag === "full") {
      oscActor.send({ _tag: "measure", width: 120 })
    }
  })
  armed = true
  expect(() => oscActor.send({ _tag: "measure", width: 120 })).toThrow(StepLimitExceeded)

  // `/verify` `eventually` catches the 120px full <-> compact livelock!
  const liveReport = verify(oscillating, {
    events: [{ _tag: "measure", width: 120 }],
    eventually: {
      stabilizes: (s) => s._tag === "settled",
    },
  })
  expect(liveReport).toMatchObject({ _tag: "broken", invariant: "stabilizes" })

  // 2. parallel/kitchen.md: `always` releases meal automatically even on `removeDrink`!
  type Kitchen =
    | {
        readonly _tag: "preparing"
        readonly grillDone: boolean
        readonly drinkDone: boolean | "none"
      }
    | { readonly _tag: "ready" }
  const kitchenMachine = machine<{
    state: Kitchen
    event: { readonly _tag: "grillReady" } | { readonly _tag: "removeDrink" }
  }>()({
    initial: { _tag: "preparing", grillDone: false, drinkDone: false },
    states: {
      preparing: {
        to: ["ready"],
        on: {
          grillReady: (s) => ({ ...s, grillDone: true }),
          removeDrink: (s) => ({ ...s, drinkDone: "none" }),
        },
        always: (s) =>
          s.grillDone && (s.drinkDone === true || s.drinkDone === "none")
            ? { _tag: "ready" }
            : undefined,
      },
      ready: { to: [] },
    },
  })
  const k = actor(kitchenMachine)
  k.send("grillReady")
  expect(k.get()._tag).toBe("preparing")
  k.send("removeDrink")
  expect(k.get()).toEqual({ _tag: "ready" })

  // 3. controls/enrollment.md: trapped `error` state with benign same-tag `toggleHelp` is caught as `stuck`!
  type Enroll =
    | { readonly _tag: "start" }
    | { readonly _tag: "error"; readonly showHelp: boolean }
    | { readonly _tag: "done" }
  const trapped = machine<{
    state: Enroll
    event: { readonly _tag: "fail" } | { readonly _tag: "toggleHelp" }
  }>()({
    initial: { _tag: "start" },
    states: {
      start: { to: ["error"], on: { fail: () => ({ _tag: "error", showHelp: false }) } },
      error: {
        to: ["done"], // forgot retry handler, only has benign same-tag `toggleHelp`!
        on: { toggleHelp: (s) => ({ ...s, showHelp: !s.showHelp }) },
      },
      done: { to: [] },
    },
  })
  expect(verify(trapped, { events: ["fail", "toggleHelp"] })).toEqual({
    _tag: "incomplete",
    states: 3,
    unreached: ["done"],
    stuck: ["error"],
  })
})

// Corpus: connections/sender.md, operations/maintenance.md, durability/units.md, durability/upgrade.md, shopping/code.md
// Tests all SOTA `/persist` upgrades: `encode` with `skip`/`clear`, schema output persistence,
// `migrate`, rolling-deploy version safety, `ttl` expiry, `onSaveError: "keep"`, `removeCorrupt`.
test("corpus `sender`, `maintenance`, `units`, `upgrade`, `code`: SOTA `/persist` evolution & durability", () => {
  // 1. connections/sender.md & operations/maintenance.md: `skip` preserves checkpoint across transient states,
  //    `clear` deletes on terminal state, and `result.value` persists schema transformations!
  type Sender =
    | {
        readonly _tag: "draft"
        readonly number?: string | undefined
        readonly ephemeralUi?: string
      }
    | { readonly _tag: "buying"; readonly number?: string | undefined }
    | { readonly _tag: "done" }

  const SenderPersistedSchema = z.object({
    _tag: z.literal("draft"),
    number: z.string().optional(),
  }) // Zod strips `ephemeralUi`!

  const senderMachine = machine<{
    state: Sender
    event:
      | { readonly _tag: "setNumber"; readonly number: string }
      | { readonly _tag: "buy" }
      | { readonly _tag: "finish" }
  }>()({
    initial: { _tag: "draft" },
    states: {
      draft: {
        to: ["buying"],
        on: {
          setNumber: (_, { number }) => ({ _tag: "draft", number, ephemeralUi: "open" }),
          buy: (s) => ({ _tag: "buying", ...(s.number !== undefined ? { number: s.number } : {}) }),
        },
      },
      buying: { to: ["done"], on: { finish: () => ({ _tag: "done" }) } },
      done: { to: [] },
    },
  })

  const persist = createPersister("local", { version: 1 })
  const slot = persist("sender", SenderPersistedSchema, {
    encode: (s: Sender) => (s._tag === "buying" ? skip : s._tag === "done" ? clear : s),
  })

  const a1 = actor(senderMachine, { slot })
  a1.send({ _tag: "setNumber", number: "+15550001" })
  // Schema stripped `ephemeralUi` — written JSON must contain `result.value`, NOT raw `state`!
  expect(JSON.parse(localStorage.getItem("sender")!)).toEqual({
    version: 1,
    state: { _tag: "draft", number: "+15550001" },
  })

  // Moving to transient `buying` returns `skip`: durable checkpoint is preserved!
  a1.send("buy")
  expect(JSON.parse(localStorage.getItem("sender")!)).toEqual({
    version: 1,
    state: { _tag: "draft", number: "+15550001" },
  })

  // Moving to terminal `done` returns `clear`: key is removed cleanly!
  a1.send("finish")
  expect(localStorage.getItem("sender")).toBeNull()

  // 2. durability/units.md: `migrate` converts v1 seconds -> v2 ms cleanly!
  const v2Schema = z.object({ _tag: z.literal("paused"), elapsedMs: z.number() })
  localStorage.setItem(
    "rec",
    JSON.stringify({ version: 1, state: { _tag: "paused", elapsedSec: 12 } }),
  )
  const migratedSlot = persist("rec", v2Schema, {
    version: 2,
    migrate: (saved, found) => {
      if (found === 1 && saved && typeof saved === "object" && "elapsedSec" in saved) {
        return {
          _tag: "paused",
          elapsedMs: (saved as { elapsedSec: number }).elapsedSec * 1000,
        }
      }
      return undefined
    },
  })
  expect(migratedSlot.load()).toEqual({ _tag: "paused", elapsedMs: 12_000 })

  // 3. durability/upgrade.md: older v1 worker preserves v2 record on version mismatch (never deletes!).
  const discards: Array<Discard> = []
  localStorage.setItem("app", JSON.stringify({ version: 2, state: { _tag: "v2Step" } }))
  const v1Persist = createPersister("local", {
    version: 1,
    removeCorrupt: true,
    onDiscard: (_, r) => discards.push(r),
  })
  expect(v1Persist("app", SenderPersistedSchema).load()).toBeUndefined()
  expect(discards).toEqual([{ _tag: "version", found: 2 }])
  // v2 record is STILL intact on disk!
  expect(localStorage.getItem("app")).not.toBeNull()

  // Corrupt JSON IS removed when `removeCorrupt: true`.
  localStorage.setItem("corrupt", "{bad")
  expect(v1Persist("corrupt", SenderPersistedSchema).load()).toBeUndefined()
  expect(localStorage.getItem("corrupt")).toBeNull()

  // 4. shopping/code.md: `ttl` expires after 48h and removes key!
  let fakeNow = 1_000
  const ttlPersist = createPersister("local", {
    now: () => fakeNow,
    onDiscard: (_, r) => discards.push(r),
  })
  const codeSlot = ttlPersist(
    "offer",
    z.object({ _tag: z.literal("revealed"), code: z.string() }),
    { ttl: 48 * 60 * 60 * 1_000 },
  )
  const revealed = { _tag: "revealed", code: "SAVE20" } as const
  codeSlot.save(revealed)
  fakeNow += 47 * 60 * 60 * 1_000
  expect(codeSlot.load()).toEqual({ _tag: "revealed", code: "SAVE20" })
  fakeNow += 2 * 60 * 60 * 1_000
  expect(codeSlot.load()).toBeUndefined()
  expect(localStorage.getItem("offer")).toBeNull()
  expect(discards.at(-1)).toEqual({ _tag: "expired", savedAt: 1_000 })

  // 5. `onSaveError: "keep"` preserves prior durable checkpoint on transient write error!
  let failWrite = false
  const store = new Map<string, string>()
  const flakyStorage: Storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      if (failWrite) throw new Error("disk full")
      store.set(k, v)
    },
    removeItem: (k) => void store.delete(k),
  }
  const durable = createPersister(flakyStorage, { onSaveError: "keep" })
  const durableSlot = durable("job", SenderPersistedSchema)
  const draft1 = { _tag: "draft", number: "1" } as const
  const draft2 = { _tag: "draft", number: "2" } as const
  durableSlot.save(draft1)
  failWrite = true
  durableSlot.save(draft2)
  expect(durableSlot.load()).toEqual({ _tag: "draft", number: "1" })
})

// Subtle runtime soundness regressions from corpus audit:
// 1. Pre-validation throwing `RangeError` leaves state & activity untouched and never notifies `waitFor`.
// 2. Refused `invoke`/`after` stays parked across StrictMode unsubscribe + re-subscribe.
test("runtime soundness: pre-validation protects state/waitFor, and refused work stays parked across remount", async () => {
  vi.useFakeTimers()

  // 1. Pre-validation before teardown/commit/waitFor:
  type S = { readonly _tag: "a"; readonly delay: number }
  const m = machine<{ state: S; event: { readonly _tag: "set"; readonly delay: number } }>()({
    initial: { _tag: "a", delay: 100 },
    states: {
      a: {
        to: [],
        on: { set: (_, { delay }) => ({ _tag: "a", delay }) },
        run: (_, { signal }) => {
          signals.push(signal)
        },
        after: { ms: (s) => s.delay, to: (s) => s },
      },
    },
  })
  const signals: Array<AbortSignal> = []
  const running = actor(m, { start: true })
  let waiterResolved = false
  const w = running.waitFor(() => {
    waiterResolved = true
    return true
  })

  expect(() => running.send({ _tag: "set", delay: -5 })).toThrow(RangeError)
  expect(running.get()).toEqual({ _tag: "a", delay: 100 })
  expect(signals[0]!.aborted).toBe(false)
  await Promise.resolve()
  expect(waiterResolved).toBe(false)
  running.stop()
  await expect(w).rejects.toThrow(ActorStopped)

  // 2. Refused `invoke` & `after` stay parked across unsubscribe + re-subscribe (StrictMode)!
  let invokeRuns = 0
  let afterTicks = 0
  const parkedMachine = machine<{
    state: { readonly _tag: "only" }
    event: { readonly _tag: "noop" }
  }>()({
    initial: { _tag: "only" },
    states: {
      only: {
        to: [],
        invoke: (task) =>
          task({
            run: async () => {
              invokeRuns += 1
            },
            done: (s) => s,
            fail: (s) => s,
          }),
        after: {
          ms: 50,
          to: (s) => {
            afterTicks += 1
            return s
          },
        },
      },
    },
  })
  const p = actor(parkedMachine)
  const u1 = p.subscribe(() => {})
  await Promise.resolve()
  vi.advanceTimersByTime(50)
  expect(invokeRuns).toBe(1)
  expect(afterTicks).toBe(1)

  // Unsubscribe & re-subscribe: MUST NOT re-run already-settled invoke or already-fired timer!
  u1()
  const u2 = p.subscribe(() => {})
  await Promise.resolve()
  vi.advanceTimersByTime(100)
  expect(invokeRuns).toBe(1)
  expect(afterTicks).toBe(1)
  u2()

  // 3. `always` round-trip (`a -> b -(always)-> a`) cleanly restarts `a`'s effects!
  const roundTripSignals: Array<AbortSignal> = []
  const roundTripMachine = machine<{
    state: { readonly _tag: "a"; readonly n: number } | { readonly _tag: "b"; readonly n: number }
    event: { readonly _tag: "bounce" }
  }>()({
    initial: { _tag: "a", n: 0 },
    states: {
      a: {
        to: ["b"],
        on: { bounce: (s) => ({ _tag: "b", n: s.n + 1 }) },
        run: (_, { signal }) => {
          roundTripSignals.push(signal)
        },
      },
      b: {
        to: ["a"],
        always: (s) => ({ _tag: "a", n: s.n }),
      },
    },
  })
  const rt = actor(roundTripMachine, { start: true })
  expect(roundTripSignals).toHaveLength(1)
  rt.send("bounce")
  expect(rt.get()).toEqual({ _tag: "a", n: 1 })
  expect(roundTripSignals).toHaveLength(2)
  expect(roundTripSignals[0]!.aborted).toBe(true)
  expect(roundTripSignals[1]!.aborted).toBe(false)
  rt.stop()

  // 4. Transitioning to a new state with an invalid negative `after.ms` fails atomically before commit!
  const crossSignals: Array<AbortSignal> = []
  const crossBadMachine = machine<{
    state: { readonly _tag: "ok" } | { readonly _tag: "bad"; readonly delay: number }
    event: { readonly _tag: "go" }
  }>()({
    initial: { _tag: "ok" },
    states: {
      ok: {
        to: ["bad"],
        on: { go: () => ({ _tag: "bad", delay: -10 }) },
        run: (_, { signal }) => {
          crossSignals.push(signal)
        },
      },
      bad: {
        to: [],
        after: { ms: (s) => s.delay, to: (s) => s },
      },
    },
  })
  const cb = actor(crossBadMachine, { start: true })
  expect(() => cb.send("go")).toThrow(RangeError)
  expect(cb.get()).toEqual({ _tag: "ok" })
  expect(crossSignals[0]!.aborted).toBe(false)
  cb.stop()
})

test("`/verify` catches `IllegalTransition`, `always` cycles (`StepLimitExceeded`), `RangeError`, and boundary invariants", () => {
  // 1. `always` cycle caught as `broken` with `StepLimitExceeded`
  type Loop = { readonly _tag: "a" } | { readonly _tag: "b" }
  const cycleMachine = machine<{ state: Loop; event: { readonly _tag: "go" } }>()({
    initial: { _tag: "a" },
    states: {
      a: { to: ["b"], on: { go: () => ({ _tag: "b" }) }, always: () => ({ _tag: "b" }) },
      b: { to: ["a"], always: () => ({ _tag: "a" }) },
    },
  })
  const cycleReport = verify(cycleMachine, { events: ["go"] })
  expect(cycleReport).toMatchObject({ _tag: "broken" })
  expect(cycleReport._tag === "broken" && cycleReport.error).toBeInstanceOf(StepLimitExceeded)

  // 2. `IllegalTransition` from untyped handler caught as `broken` instead of crashing `verify`
  const illegalMachine = machine<{ state: Loop; event: { readonly _tag: "go" } }>()({
    initial: { _tag: "a" },
    states: {
      a: { to: [], on: { go: (() => ({ _tag: "b" })) as never } },
      b: { to: [] },
    },
  })
  const illegalReport = verify(illegalMachine, { events: ["go"] })
  expect(illegalReport).toMatchObject({ _tag: "broken", invariant: "a cannot move to b on go" })

  // 3. Invariant breaking right at the `maxStates` boundary is reported as `broken`, not `partial`
  type Count = { readonly _tag: "c"; readonly n: number }
  const countMachine = machine<{ state: Count; event: { readonly _tag: "inc" } }>()({
    initial: { _tag: "c", n: 0 },
    states: {
      c: { to: [], on: { inc: (s) => ({ _tag: "c", n: s.n + 1 }) } },
    },
  })
  const boundaryReport = verify(countMachine, {
    events: ["inc"],
    maxStates: 3, // sees n=0, n=1, n=2, then evaluates n=3 which breaks invariant BEFORE partial!
    invariants: { "n < 3": (s) => s.n < 3 },
  })
  expect(boundaryReport).toMatchObject({ _tag: "broken", invariant: "n < 3" })
})
