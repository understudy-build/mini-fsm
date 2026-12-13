import { afterEach, expect, test, vi } from "vitest"

import {
  actor,
  IllegalTransition,
  machine,
  match,
  matches,
  type StepRecord,
} from "../../src/index.ts"
import { verify } from "../../src/verify.ts"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type Payment =
  | { readonly _tag: "idle" }
  | { readonly _tag: "paying"; readonly invoice: string }
  | { readonly _tag: "confirming"; readonly invoice: string }
  | { readonly _tag: "redirecting"; readonly invoice: string }

type PaymentEvent =
  | { readonly _tag: "pay"; readonly invoice: string }
  | { readonly _tag: "confirm"; readonly invoice: string }
  | { readonly _tag: "cancel" }

type PaymentOutput =
  | { readonly _tag: "redirect"; readonly url: string }
  | { readonly _tag: "payFailed"; readonly error: unknown }
  | { readonly _tag: "confirmFailed"; readonly error: unknown }

type PaymentDeps = {
  readonly pay: (
    invoice: string,
    options: { readonly signal: AbortSignal },
  ) => Promise<"paid" | "challenged">
  readonly confirm: (
    invoice: string,
    options: { readonly signal: AbortSignal },
  ) => Promise<{ readonly _tag: "paid" } | { readonly _tag: "redirect"; readonly url: string }>
}

const paymentMachine = machine<{
  state: Payment
  event: PaymentEvent
  output: PaymentOutput
  deps: PaymentDeps
}>()({
  initial: "idle",
  on: {
    cancel: {
      from: ["paying", "confirming"],
      handle: "idle",
    },
  },
  states: {
    idle: {
      to: ["paying", "confirming"],
      on: {
        pay: (_, { invoice }) => ({ _tag: "paying", invoice }),
        confirm: (_, { invoice }) => ({ _tag: "confirming", invoice }),
      },
    },
    paying: {
      to: ["idle", "confirming"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.pay(invoice, { signal }),
          done: ({ invoice }, result) =>
            result === "challenged" ? { _tag: "confirming", invoice } : "idle",
          fail: (_, error, emit) => {
            emit({ _tag: "payFailed", error })
            return "idle"
          },
        }),
    },
    confirming: {
      to: ["idle", "redirecting"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.confirm(invoice, { signal }),
          done: ({ invoice }, result, emit) => {
            if (result._tag === "paid") return "idle"
            emit({ _tag: "redirect", url: result.url })
            return { _tag: "redirecting", invoice }
          },
          fail: (_, error, emit) => {
            emit({ _tag: "confirmFailed", error })
            return "idle"
          },
        }),
    },
    redirecting: {
      to: "idle",
      after: {
        ms: 5_000,
        to: "idle",
      },
    },
  },
})

test("chains invokes, dispatches exhaustive `onOutput` map, and fires `after` timer", async () => {
  vi.useFakeTimers()
  const pay = Promise.withResolvers<"paid" | "challenged">()
  const confirm = Promise.withResolvers<
    { readonly _tag: "paid" } | { readonly _tag: "redirect"; readonly url: string }
  >()
  const log: Array<string> = []
  const records: Array<StepRecord<Payment, PaymentEvent, PaymentOutput>> = []

  const running = actor(paymentMachine, {
    deps: {
      pay: () => pay.promise,
      confirm: () => confirm.promise,
    },
    onStep: (record) => records.push(record),
    onOutput: {
      redirect: ({ url }) => log.push(`redirect:${url}`),
      payFailed: ({ error }) => log.push(`payFailed:${String(error)}`),
      confirmFailed: ({ error }) => log.push(`confirmFailed:${String(error)}`),
    },
  })
  const stop = running.subscribe(() => {})

  running.send({ _tag: "pay", invoice: "inv-42" })
  expect(running.get()).toEqual({ _tag: "paying", invoice: "inv-42" })
  expect(matches(running.get(), "paying", "confirming")).toBe(true)

  pay.resolve("challenged")
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "confirming", invoice: "inv-42" })

  confirm.resolve({ _tag: "redirect", url: "https://bank.example/3ds" })
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "redirecting", invoice: "inv-42" })
  expect(log).toEqual(["redirect:https://bank.example/3ds"])

  vi.advanceTimersByTime(4_999)
  expect(running.get()._tag).toBe("redirecting")
  vi.advanceTimersByTime(1)
  expect(running.get()).toEqual({ _tag: "idle" })

  expect(records.map((r) => [r.prev._tag, r.trigger._tag, r.step._tag])).toEqual([
    ["idle", "event", "entered"],
    ["paying", "done", "entered"],
    ["confirming", "done", "entered"],
    ["redirecting", "after", "entered"],
  ])
  stop()
})

test("routes invoke rejections and synchronous throws to `fail` and drops stale settlements", async () => {
  const pay = Promise.withResolvers<"paid" | "challenged">()
  const errors: Array<unknown> = []
  const running = actor(paymentMachine, {
    deps: {
      pay: () => pay.promise,
      confirm: () => {
        throw new Error("sync boom")
      },
    },
    onOutput: {
      redirect: () => {},
      payFailed: ({ error }) => errors.push(error),
      confirmFailed: ({ error }) => errors.push(error),
    },
  })
  const stop = running.subscribe(() => {})

  // Leave `paying` via scoped `cancel` before settlement: late resolve is dropped.
  running.send({ _tag: "pay", invoice: "inv-1" })
  running.send({ _tag: "cancel" })
  expect(running.get()).toEqual({ _tag: "idle" })
  pay.resolve("challenged")
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "idle" })

  // Synchronous throw inside `invoke.run` goes to `fail`.
  running.send({ _tag: "confirm", invoice: "inv-2" })
  await vi.waitFor(() => expect(running.get()).toEqual({ _tag: "idle" }))
  expect(errors).toEqual([new Error("sync boom")])
  stop()
})

test("debounced auto-save queue: `after.resetOn` debounces identical edits without synthetic `rev`, `invoke.key` preserves in-flight save, and `done` drains queued draft", async () => {
  vi.useFakeTimers()
  type AutoSave =
    | { readonly _tag: "idle" }
    | { readonly _tag: "editing"; readonly draft: string }
    | { readonly _tag: "saving"; readonly current: string; readonly queued?: string }
    | { readonly _tag: "failed"; readonly draft: string }

  type AutoSaveEvent =
    | { readonly _tag: "edit"; readonly draft: string }
    | { readonly _tag: "retry" }

  const calls: Array<{ readonly draft: string; readonly signal: AbortSignal }> = []
  const resolvers: Array<PromiseWithResolvers<void>> = []

  const autoSave = machine<{
    state: AutoSave
    event: AutoSaveEvent
    deps: { readonly save: (draft: string, signal: AbortSignal) => Promise<void> }
  }>()({
    initial: "idle",
    states: {
      idle: {
        to: "editing",
        on: { edit: (_, { draft }) => ({ _tag: "editing", draft }) },
      },
      editing: {
        to: "saving",
        on: { edit: (_, { draft }) => ({ _tag: "editing", draft }) },
        after: {
          ms: 1_500,
          resetOn: "edit",
          to: (s) => ({ _tag: "saving", current: s.draft }),
        },
      },
      saving: {
        to: ["idle", "failed"],
        on: { edit: (s, { draft }) => ({ ...s, queued: draft }) },
        invoke: (task) =>
          task({
            run: ({ current }, { deps, signal }) => deps.save(current, signal),
            key: (s) => s.current,
            done: (s) => (s.queued !== undefined ? { _tag: "saving", current: s.queued } : "idle"),
            fail: (s) => ({ _tag: "failed", draft: s.queued ?? s.current }),
          }),
      },
      failed: {
        to: ["saving", "editing"],
        on: {
          retry: (s) => ({ _tag: "saving", current: s.draft }),
          edit: (_, { draft }) => ({ _tag: "editing", draft }),
        },
      },
    },
  })

  const running = actor(autoSave, {
    deps: {
      save: (draft, signal) => {
        calls.push({ draft, signal })
        const p = Promise.withResolvers<void>()
        resolvers.push(p)
        return p.promise
      },
    },
  })
  const stop = running.subscribe(() => {})

  running.send({ _tag: "edit", draft: "a" })
  vi.advanceTimersByTime(1_000)
  // Even an identical edit resets the 1500ms debounce timer without needing a synthetic `rev` field.
  running.send({ _tag: "edit", draft: "a" })
  vi.advanceTimersByTime(1_000)
  expect(running.get()).toEqual({ _tag: "editing", draft: "a" })
  expect(calls).toHaveLength(0)

  running.send({ _tag: "edit", draft: "ab" })
  vi.advanceTimersByTime(1_000)
  expect(running.get()).toEqual({ _tag: "editing", draft: "ab" })
  expect(calls).toHaveLength(0)

  vi.advanceTimersByTime(500)
  expect(running.get()).toEqual({ _tag: "saving", current: "ab" })
  expect(calls.map((c) => c.draft)).toEqual(["ab"])

  // Editing while saving queues the next draft without aborting the in-flight save.
  running.send({ _tag: "edit", draft: "abc" })
  expect(calls[0]!.signal.aborted).toBe(false)
  expect(running.get()).toEqual({ _tag: "saving", current: "ab", queued: "abc" })

  // When the first save finishes, `done` sees the latest `queued` draft and starts the second save.
  resolvers[0]!.resolve()
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "saving", current: "abc" })
  expect(calls.map((c) => c.draft)).toEqual(["ab", "abc"])

  resolvers[1]!.resolve()
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "idle" })
  stop()
})

test("`abortOnUnsubscribe: false` lets an active invoke settle and emit after unmount without starting chained invokes", async () => {
  type Save =
    | { readonly _tag: "idle" }
    | { readonly _tag: "saving"; readonly n: number }
    | { readonly _tag: "chaining" }
  const first = Promise.withResolvers<void>()
  const signals: Array<AbortSignal> = []
  let chainStarts = 0
  const outputs: Array<string> = []
  const saved: Array<Save> = []

  const saveMachine = machine<{
    state: Save
    event: { readonly _tag: "save" }
    output: { readonly _tag: "saved" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: { to: ["saving"], on: { save: () => ({ _tag: "saving", n: 1 }) } },
      saving: {
        to: "chaining",
        invoke: (task) =>
          task({
            abortOnUnsubscribe: false,
            run: (_, { signal }) => {
              signals.push(signal)
              return first.promise
            },
            done: (_, __, emit) => {
              emit("saved")
              return "chaining"
            },
            fail: "chaining",
          }),
      },
      chaining: {
        invoke: (task) =>
          task({
            run: () => {
              chainStarts += 1
              return new Promise(() => {})
            },
            done: () => undefined,
            fail: () => undefined,
          }),
      },
    },
  })

  const running = actor(saveMachine, {
    slot: { load: () => undefined, save: (s) => void saved.push(s) },
    onOutput: { saved: () => outputs.push("saved") },
  })
  const unsub1 = running.subscribe(() => {})
  running.send({ _tag: "save" })
  expect(signals).toHaveLength(1)

  // Unsubscribe + re-subscribe (StrictMode): does not abort or duplicate.
  unsub1()
  expect(signals[0]!.aborted).toBe(false)
  const unsub2 = running.subscribe(() => {})
  expect(signals).toHaveLength(1)

  // Unmount for real while in flight: still settles, saves, emits, and does NOT start `chaining`.
  unsub2()
  expect(signals[0]!.aborted).toBe(false)
  first.resolve()
  await Promise.resolve()
  await Promise.resolve()

  expect(running.get()).toEqual({ _tag: "chaining" })
  expect(saved).toEqual([{ _tag: "saving", n: 1 }, { _tag: "chaining" }])
  expect(outputs).toEqual(["saved"])
  expect(chainStarts).toBe(0)
})

test("`actor.stop()` aborts even `abortOnUnsubscribe: false` invokes", async () => {
  const p = Promise.withResolvers<void>()
  let captured: AbortSignal | undefined
  const m = machine<{
    state: { readonly _tag: "saving" } | { readonly _tag: "done" }
    event: { readonly _tag: "noop" }
  }>()({
    initial: { _tag: "saving" },
    states: {
      saving: {
        to: "done",
        invoke: (task) =>
          task({
            abortOnUnsubscribe: false,
            run: (_, { signal }) => {
              captured = signal
              return p.promise
            },
            done: "done",
            fail: "done",
          }),
      },
      done: {},
    },
  })

  const running = actor(m)
  const unsub = running.subscribe(() => {})
  unsub()
  expect(captured?.aborted).toBe(false)

  running.stop()
  expect(captured?.aborted).toBe(true)
  p.resolve()
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "saving" })
})

test("`after` coexists with `invoke` for request timeouts and supports dynamic `ms`", async () => {
  vi.useFakeTimers()
  type Fetch =
    | { readonly _tag: "loading"; readonly attempt: number }
    | { readonly _tag: "timedOut"; readonly attempt: number }
    | { readonly _tag: "done" }

  let requestSignal: AbortSignal | undefined
  const m = machine<{ state: Fetch; event: { readonly _tag: "retry" } }>()({
    initial: { _tag: "loading", attempt: 1 },
    states: {
      loading: {
        to: ["timedOut", "done"],
        invoke: (task) =>
          task({
            run: (_, { signal }) => {
              requestSignal = signal
              return new Promise(() => {})
            },
            done: "done",
            fail: (s) => ({ _tag: "timedOut", attempt: s.attempt }),
          }),
        after: {
          ms: (s) => s.attempt * 1_000,
          to: (s) => ({ _tag: "timedOut", attempt: s.attempt }),
        },
      },
      timedOut: {
        to: ["loading"],
        on: { retry: (s) => ({ _tag: "loading", attempt: s.attempt + 1 }) },
      },
      done: { to: [] },
    },
  })

  const running = actor(m)
  const stop = running.subscribe(() => {})
  expect(requestSignal?.aborted).toBe(false)

  vi.advanceTimersByTime(1_000)
  expect(running.get()).toEqual({ _tag: "timedOut", attempt: 1 })
  expect(requestSignal?.aborted).toBe(true)

  running.send({ _tag: "retry" })
  vi.advanceTimersByTime(1_999)
  expect(running.get()).toEqual({ _tag: "loading", attempt: 2 })
  vi.advanceTimersByTime(1)
  expect(running.get()).toEqual({ _tag: "timedOut", attempt: 2 })
  stop()
})

test("`invoke.done` and `after` returning `undefined` refuse without infinite restarting", async () => {
  vi.useFakeTimers()
  let runs = 0
  let ticks = 0
  const m = machine<{ state: { readonly _tag: "loop" }; event: { readonly _tag: "noop" } }>()({
    initial: "loop",
    states: {
      loop: {
        invoke: (task) =>
          task({
            run: async () => {
              runs += 1
            },
            done: () => undefined,
            fail: () => undefined,
          }),
        after: {
          ms: 10,
          to: () => {
            ticks += 1
            return undefined
          },
        },
      },
    },
  })

  const running = actor(m)
  const stop = running.subscribe(() => {})
  await Promise.resolve()
  vi.advanceTimersByTime(100)

  expect(runs).toBe(1)
  expect(ticks).toBe(1)
  stop()
})

test("`verify` explores `invoke` samples and `after` timers automatically", () => {
  const report = verify(paymentMachine, {
    events: [
      { _tag: "pay", invoice: "inv-1" },
      { _tag: "confirm", invoice: "inv-1" },
      { _tag: "cancel" },
    ],
    invokes: {
      paying: { done: ["paid", "challenged"] },
      confirming: { done: [{ _tag: "paid" }, { _tag: "redirect", url: "https://bank.example" }] },
    },
  })
  expect(report).toEqual({ _tag: "verified", states: 4 })

  // Pure `done`, `fail`, and `after` also enforce the `to` graph.
  type Bad = { readonly _tag: "a" } | { readonly _tag: "b" }
  const bad = machine<{ state: Bad; event: { readonly _tag: "go" } }>()({
    initial: { _tag: "a" },
    states: {
      a: {
        to: [],
        after: { ms: 10, to: (() => ({ _tag: "b" })) as never },
      },
      b: { to: [] },
    },
  })
  expect(() => bad.after({ _tag: "a" })).toThrow(IllegalTransition)
})

test("`match`, bare event strings, and lazy `initial` work end to end", () => {
  const pay = Promise.withResolvers<"paid" | "challenged">()
  const records: Array<StepRecord<Payment, PaymentEvent, PaymentOutput>> = []
  const init = vi.fn<() => Payment>(() => ({ _tag: "idle" }))

  // When `slot.load()` hits, lazy `initial()` is not called unless `actor.initial` is read.
  const restored = actor(paymentMachine, {
    initial: init,
    slot: { load: () => ({ _tag: "paying", invoice: "saved" }), save: () => {} },
    deps: { pay: () => pay.promise, confirm: async () => ({ _tag: "paid" }) },
    onOutput: () => {},
  })
  expect(restored.get()).toEqual({ _tag: "paying", invoice: "saved" })
  expect(init).not.toHaveBeenCalled()
  expect(restored.initial).toEqual({ _tag: "idle" })
  expect(restored.initial).toEqual({ _tag: "idle" })
  expect(init).toHaveBeenCalledTimes(1)

  // Bare event string normalizes to `{ _tag: "cancel" }` in `StepRecord`.
  const running = actor(paymentMachine, {
    deps: { pay: () => pay.promise, confirm: async () => ({ _tag: "paid" }) },
    onStep: (record) => records.push(record),
    onOutput: () => {},
  })
  running.send({ _tag: "pay", invoice: "inv-9" })
  expect(running.can("cancel")).toBe(true)
  expect(
    match(running.get(), {
      idle: () => "idle",
      paying: ({ invoice }) => `paying:${invoice}`,
      confirming: ({ invoice }) => `confirming:${invoice}`,
      redirecting: ({ invoice }) => `redirecting:${invoice}`,
    }),
  ).toBe("paying:inv-9")

  running.send("cancel")
  expect(running.get()).toEqual({ _tag: "idle" })
  expect(records[1]?.trigger).toEqual({ _tag: "event", event: { _tag: "cancel" } })
})

test("conditional `after.ms` pauses when returning `undefined` and resumes when defined again", () => {
  vi.useFakeTimers()
  type Banner = { readonly _tag: "idle" } | { readonly _tag: "open"; readonly pinned: boolean }
  type BannerEvent =
    | { readonly _tag: "show" }
    | { readonly _tag: "pin" }
    | { readonly _tag: "unpin" }

  const banner = machine<{ state: Banner; event: BannerEvent }>()({
    initial: { _tag: "idle" },
    states: {
      idle: { to: ["open"], on: { show: () => ({ _tag: "open", pinned: false }) } },
      open: {
        to: ["idle"],
        on: {
          pin: () => ({ _tag: "open", pinned: true }),
          unpin: () => ({ _tag: "open", pinned: false }),
        },
        after: {
          ms: (s) => (s.pinned ? undefined : 1_000),
          to: () => ({ _tag: "idle" }),
        },
      },
    },
  })

  const running = actor(banner)
  const stop = running.subscribe(() => {})

  running.send("show")
  vi.advanceTimersByTime(500)
  // Pinning turns `ms` into `undefined`, cancelling the active timer.
  running.send("pin")
  vi.advanceTimersByTime(5_000)
  expect(running.get()).toEqual({ _tag: "open", pinned: true })

  // Unpinning returns a delay again, starting a fresh timer.
  running.send("unpin")
  vi.advanceTimersByTime(999)
  expect(running.get()).toEqual({ _tag: "open", pinned: false })
  vi.advanceTimersByTime(1)
  expect(running.get()).toEqual({ _tag: "idle" })

  // `verify` skips `after` while `pinned: true` (so omitting `unpin` reports `open` as stuck).
  expect(verify(banner, { events: ["show", "pin"] })).toEqual({
    _tag: "incomplete",
    states: 3,
    unreached: [],
    stuck: ["open"],
  })
  expect(verify(banner, { events: ["show", "pin", "unpin"] })).toEqual({
    _tag: "verified",
    states: 3,
  })
  stop()
})

test("`invoke.key` change on a same-tag event returns `entered`, aborts in-flight invoke, and restarts", async () => {
  type Query =
    | { readonly _tag: "loading"; readonly q: string }
    | { readonly _tag: "done"; readonly q: string; readonly items: ReadonlyArray<string> }
  const calls: Array<{ readonly q: string; readonly signal: AbortSignal }> = []
  const resolvers: Array<PromiseWithResolvers<ReadonlyArray<string>>> = []

  const search = machine<{
    state: Query
    event: { readonly _tag: "search"; readonly q: string }
    deps: { readonly fetch: (q: string, signal: AbortSignal) => Promise<ReadonlyArray<string>> }
  }>()({
    initial: { _tag: "loading", q: "a" },
    states: {
      loading: {
        to: "done",
        on: { search: (_, { q }) => ({ _tag: "loading", q }) },
        invoke: (task) =>
          task({
            key: (s) => s.q,
            run: ({ q }, { deps, signal }) => deps.fetch(q, signal),
            done: ({ q }, items) => ({ _tag: "done", q, items }),
            fail: ({ q }) => ({ _tag: "done", q, items: [] }),
          }),
      },
      done: {},
    },
  })

  expect(search.transition({ _tag: "loading", q: "a" }, { _tag: "search", q: "a" })._tag).toBe(
    "stayed",
  )
  expect(search.transition({ _tag: "loading", q: "a" }, { _tag: "search", q: "ab" })._tag).toBe(
    "entered",
  )

  const running = actor(search, {
    deps: {
      fetch: (q, signal) => {
        calls.push({ q, signal })
        const p = Promise.withResolvers<ReadonlyArray<string>>()
        resolvers.push(p)
        return p.promise
      },
    },
  })
  const stop = running.subscribe(() => {})
  expect(calls.map((c) => c.q)).toEqual(["a"])

  // Same key keeps invoke running; new key aborts old and starts new.
  running.send({ _tag: "search", q: "a" })
  expect(calls).toHaveLength(1)
  expect(calls[0]!.signal.aborted).toBe(false)

  running.send({ _tag: "search", q: "ab" })
  expect(calls[0]!.signal.aborted).toBe(true)
  expect(calls.map((c) => c.q)).toEqual(["a", "ab"])

  resolvers[1]!.resolve(["ab-hit"])
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "done", q: "ab", items: ["ab-hit"] })
  stop()
})

test("refused `done`, `fail`, and `after` stay parked across later `subscribe` and same-tag `stayed` events", async () => {
  vi.useFakeTimers()
  let runs = 0
  let ticks = 0
  type Park = { readonly _tag: "park"; readonly n: number }
  const m = machine<{ state: Park; event: { readonly _tag: "touch" } }>()({
    initial: { _tag: "park", n: 0 },
    states: {
      park: {
        on: { touch: (s) => ({ _tag: "park", n: s.n + 1 }) },
        invoke: (task) =>
          task({
            run: async () => {
              runs += 1
            },
            done: () => undefined,
            fail: () => undefined,
          }),
        after: {
          ms: 20,
          to: () => {
            ticks += 1
            return undefined
          },
        },
      },
    },
  })

  const running = actor(m)
  const stop1 = running.subscribe(() => {})
  await Promise.resolve()
  vi.advanceTimersByTime(20)
  expect(runs).toBe(1)
  expect(ticks).toBe(1)

  // Unrelated same-tag `stayed` event and a second subscriber must not restart refused work.
  running.send("touch")
  const stop2 = running.subscribe(() => {})
  await Promise.resolve()
  vi.advanceTimersByTime(100)
  expect(running.get()).toEqual({ _tag: "park", n: 1 })
  expect(runs).toBe(1)
  expect(ticks).toBe(1)
  stop1()
  stop2()
})

test("`ensureStarted` does not arm `after` timer if synchronous `run` unsubscribes or stops the actor", () => {
  vi.useFakeTimers()
  type Flow =
    | { readonly _tag: "idle" }
    | { readonly _tag: "a" }
    | { readonly _tag: "b" }
    | { readonly _tag: "c" }
  const flow = machine<{
    state: Flow
    event: { readonly _tag: "start" } | { readonly _tag: "go" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: { to: ["a"], on: { start: () => ({ _tag: "a" }) } },
      a: {
        to: "b",
        on: { go: "b" },
        effect: (_, { send }) => send("go"),
      },
      b: {
        to: ["c"],
        after: { ms: 50, to: () => ({ _tag: "c" }) },
      },
      c: { to: [] },
    },
  })

  const running = actor(flow)
  const unsub = running.subscribe((s) => {
    if (s._tag === "b") unsub()
  })
  running.send("start")
  expect(running.get()).toEqual({ _tag: "b" })
  vi.advanceTimersByTime(200)
  expect(running.get()).toEqual({ _tag: "b" })

  // Also when `run` calls `actor.stop()` synchronously during `subscribe()`.
  type StopFlow = { readonly _tag: "a" } | { readonly _tag: "b" }
  const stopFlow = machine<{ state: StopFlow; event: { readonly _tag: "noop" } }>()({
    initial: { _tag: "a" },
    states: {
      a: {
        to: "b",
        effect: () => {
          stoppedActor.stop()
        },
        after: { ms: 50, to: "b" },
      },
      b: { to: [] },
    },
  })
  const stoppedActor = actor(stopFlow)
  stoppedActor.subscribe(() => {})
  vi.advanceTimersByTime(200)
  expect(stoppedActor.get()).toEqual({ _tag: "a" })
})

test("unified re-entry: `after.resetOn` resets `after`, `after` same-tag restarts `invoke`, and `done` same-tag resets deadline `after`", async () => {
  vi.useFakeTimers()
  // 1. `after.resetOn` on a state with `after` resets the timer (even when handler returns `s` unchanged).
  type Poke = { readonly _tag: "wait"; readonly count: number } | { readonly _tag: "done" }
  const pokeMachine = machine<{
    state: Poke
    event: { readonly _tag: "poke" } | { readonly _tag: "refuse" }
  }>()({
    initial: { _tag: "wait", count: 0 },
    states: {
      wait: {
        to: "done",
        on: {
          poke: (s) => ({ _tag: "wait", count: s.count + 1 }),
          refuse: () => undefined,
        },
        after: { ms: 50, resetOn: "*", to: "done" },
      },
      done: {},
    },
  })
  const p = actor(pokeMachine)
  const stopP = p.subscribe(() => {})
  vi.advanceTimersByTime(40)
  // Refused event does NOT reset the timer.
  p.send("refuse")
  p.send("poke")
  vi.advanceTimersByTime(40)
  expect(p.get()).toEqual({ _tag: "wait", count: 1 })
  vi.advanceTimersByTime(10)
  expect(p.get()).toEqual({ _tag: "done" })
  stopP()

  // 2. `after` returning same-tag aborts & restarts `invoke`, and `done` returning same-tag resets deadline `after`.
  type Retry =
    | { readonly _tag: "trying"; readonly attempt: number; readonly more: boolean }
    | { readonly _tag: "done" }
  const signals: Array<AbortSignal> = []
  const resolvers: Array<PromiseWithResolvers<void>> = []
  const retryMachine = machine<{ state: Retry; event: { readonly _tag: "noop" } }>()({
    initial: { _tag: "trying", attempt: 1, more: true },
    states: {
      trying: {
        to: "done",
        invoke: (task) =>
          task({
            run: (_, { signal }) => {
              signals.push(signal)
              const r = Promise.withResolvers<void>()
              resolvers.push(r)
              return r.promise
            },
            done: (s) =>
              s.more ? { _tag: "trying", attempt: s.attempt + 1, more: false } : "done",
            fail: "done",
          }),
        after: {
          ms: 100,
          to: (s) => ({ _tag: "trying", attempt: s.attempt + 1, more: s.more }),
        },
      },
      done: {},
    },
  })

  const r = actor(retryMachine)
  const stopR = r.subscribe(() => {})
  expect(signals).toHaveLength(1)

  // Timeout fires at 100ms: aborts attempt 1 invoke and starts attempt 2.
  vi.advanceTimersByTime(100)
  expect(signals[0]!.aborted).toBe(true)
  expect(signals).toHaveLength(2)
  expect(r.get()).toEqual({ _tag: "trying", attempt: 2, more: true })

  // Attempt 2 settles at 80ms into attempt 3: deadline `after` must reset to a fresh 100ms!
  vi.advanceTimersByTime(80)
  resolvers[1]!.resolve()
  await Promise.resolve()
  expect(r.get()).toEqual({ _tag: "trying", attempt: 3, more: false })
  expect(signals).toHaveLength(3)

  vi.advanceTimersByTime(50)
  expect(signals[2]!.aborted).toBe(false)
  resolvers[2]!.resolve()
  await Promise.resolve()
  expect(r.get()).toEqual({ _tag: "done" })
  stopR()
})

test("`deps` getter in `actor` and `deps` inside `run` stay fresh, and scoped `on` returning `undefined` refuses", async () => {
  const seen: Array<string> = []
  let version = 1
  type Stream = { readonly _tag: "idle" } | { readonly _tag: "live" }
  type StreamEvent = { readonly _tag: "go" } | { readonly _tag: "stop" }
  const stream = machine<{
    state: Stream
    event: StreamEvent
    output: { readonly _tag: "blocked" }
    deps: { readonly tag: () => string }
  }>()({
    initial: { _tag: "idle" },
    on: {
      stop: {
        from: ["live"],
        handle: (_, __, emit) => {
          if (version === 1) {
            emit({ _tag: "blocked" })
            return undefined
          }
          return { _tag: "idle" }
        },
      },
    },
    states: {
      idle: { to: "live", on: { go: "live" } },
      live: {
        to: "idle",
        effect: (_, { deps }) => {
          seen.push(deps.tag())
        },
      },
    },
  })

  const outputs: Array<string> = []
  const running = actor(stream, {
    deps: () => ({ tag: () => `v${version}` }),
    onOutput: { blocked: () => outputs.push("blocked") },
  })
  const stop = running.subscribe(() => {})
  running.send("go")
  expect(seen).toEqual(["v1"])

  // Scoped `on` returning `undefined` refuses and still emits outputs.
  running.send("stop")
  expect(running.get()).toEqual({ _tag: "live" })
  expect(outputs).toEqual(["blocked"])

  version = 2
  running.send("stop")
  expect(running.get()).toEqual({ _tag: "idle" })
  running.send("go")
  expect(seen).toEqual(["v1", "v2"])
  stop()
})

test("pure `done`/`fail` enforce `to`, `settle` isolates listener throws, and non-`machine()` objects throw loudly", async () => {
  type Bad = { readonly _tag: "a" } | { readonly _tag: "b" }
  const bad = machine<{
    state: Bad
    event: { readonly _tag: "go" }
    output: { readonly _tag: "note" }
  }>()({
    initial: { _tag: "a" },
    states: {
      a: {
        invoke: (task) =>
          task({
            run: async () => "ok",
            done: ((_: unknown, __: unknown, emit: (o: { readonly _tag: "note" }) => void) => {
              emit({ _tag: "note" })
              return { _tag: "b" }
            }) as never,
            fail: (() => ({ _tag: "b" })) as never,
          }),
      },
      b: {},
    },
  })
  expect(() => bad.done({ _tag: "a" }, "ok")).toThrow(
    expect.objectContaining({ _tag: "IllegalTransition", trigger: "done" }),
  )
  expect(() => bad.fail({ _tag: "a" }, new Error("x"))).toThrow(
    expect.objectContaining({ _tag: "IllegalTransition", trigger: "fail" }),
  )
  expect(bad.done({ _tag: "b" }, "ok")).toEqual({ _tag: "ignored" })
  expect(bad.fail({ _tag: "b" }, new Error("x"))).toEqual({ _tag: "ignored" })

  // Listener throw during `invoke` settlement reports via `queueMicrotask`, not `fail`.
  let failCalls = 0
  const boom = new Error("listener boom")
  const reported: Array<() => void> = []
  vi.stubGlobal("queueMicrotask", (fn: () => void) => reported.push(fn))
  const okMachine = machine<{ state: Bad; event: { readonly _tag: "go" } }>()({
    initial: { _tag: "a" },
    states: {
      a: {
        to: "b",
        invoke: (task) =>
          task({
            run: async () => "ok",
            done: "b",
            fail: () => {
              failCalls += 1
              return "a"
            },
          }),
      },
      b: {},
    },
  })
  const running = actor(okMachine)
  running.subscribe((s) => {
    if (s._tag === "b") throw boom
  })
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "b" })
  expect(failCalls).toBe(0)
  expect(reported).toHaveLength(1)
  expect(reported[0]).toThrow(boom)

  // Shallow spread copy of a real machine still works; hand-rolled objects throw loudly.
  const copied = actor({ ...okMachine })
  const stopCopied = copied.subscribe(() => {})
  await Promise.resolve()
  expect(copied.get()).toEqual({ _tag: "b" })
  stopCopied()

  expect(() =>
    actor({
      initial: { _tag: "a" },
      graph: { a: [], b: [] },
      transition: () => ({ _tag: "ignored" }),
      can: () => false,
      done: () => ({ _tag: "ignored" }),
      fail: () => ({ _tag: "ignored" }),
      after: () => ({ _tag: "ignored" }),
      run: () => Promise.resolve(),
    } as never),
  ).toThrow("Expected a Machine created by `machine()`")

  // `verify` works with `Promise<unknown>` invoking states.
  const raw = machine<{
    state: { readonly _tag: "loading" } | { readonly _tag: "done" } | { readonly _tag: "err" }
    event: { readonly _tag: "noop" }
  }>()({
    initial: { _tag: "loading" },
    states: {
      loading: {
        to: ["done", "err"],
        invoke: (task) =>
          task({
            run: async (): Promise<unknown> => "raw",
            done: "done",
            fail: "err",
          }),
      },
      done: {},
      err: {},
    },
  })
  expect(verify(raw, { events: [], invokes: { loading: { done: ["raw"] } } })).toEqual({
    _tag: "verified",
    states: 3,
  })
})

test("detached `abortOnUnsubscribe: false` invoke settles `waitFor` and passes `{ subscribed: false }` to `onOutput`", async () => {
  const deferred = Promise.withResolvers<string>()
  const metas: Array<boolean> = []
  const m = machine<{
    state: { readonly _tag: "idle" } | { readonly _tag: "saving" } | { readonly _tag: "saved" }
    event: { readonly _tag: "save" }
    output: { readonly _tag: "done"; readonly id: string }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: { to: ["saving"], on: { save: () => ({ _tag: "saving" }) } },
      saving: {
        to: "saved",
        invoke: (task) =>
          task({
            abortOnUnsubscribe: false,
            run: () => deferred.promise,
            done: (_, id, emit) => {
              emit({ _tag: "done", id })
              return "saved"
            },
            fail: "saved",
          }),
      },
      saved: {},
    },
  })

  const running = actor(m, {
    onOutput: {
      done: (_, meta) => metas.push(meta.subscribed),
    },
  })
  const unsub = running.subscribe(() => {})
  const settled = running.waitForStep(
    (r) => r.step._tag === "entered" && r.step.state._tag === "saved",
  )
  running.send("save")

  // Unsubscribe while in-flight: must NOT reject `waitFor`, and output must see `subscribed: false`.
  unsub()
  deferred.resolve("ok-1")

  const record = await settled
  expect(record.step).toEqual({
    _tag: "entered",
    state: { _tag: "saved" },
    outputs: [{ _tag: "done", id: "ok-1" }],
  })
  expect(metas).toEqual([false])
})

test("top-level scoped `effect` spans `from` states, restarts on `key` change, coexists with `invoke`, and aborts on exit/unsubscribe/stop", async () => {
  type S =
    | { readonly _tag: "idle" }
    | { readonly _tag: "working"; readonly rev: number; readonly doc: string }
    | { readonly _tag: "saving"; readonly rev: number; readonly doc: string }
    | { readonly _tag: "done" }
  type E =
    | { readonly _tag: "start" }
    | { readonly _tag: "bump" }
    | { readonly _tag: "switchDoc"; readonly doc: string }
    | { readonly _tag: "save" }
    | { readonly _tag: "finish" }
    | { readonly _tag: "errored"; readonly msg: string }

  const log: Array<string> = []
  const scopedSignals: Array<AbortSignal> = []
  const keyedDocs: Array<string> = []
  const allSignals: Array<AbortSignal> = []
  let saveDeferred = Promise.withResolvers<void>()
  let finiteStarts = 0

  const m = machine<{ state: S; event: E }>()({
    initial: "idle",
    effect: {
      session: {
        from: ["working", "saving"],
        start: (s, { signal }) => {
          log.push(`session:start:${s._tag}`)
          scopedSignals.push(signal)
          signal.addEventListener("abort", () => log.push("session:abort"))
        },
      },
      docSync: {
        from: ["working", "saving"],
        key: (s) => s.doc,
        start: (s) => {
          keyedDocs.push(s.doc)
        },
      },
      finite: {
        from: ["working", "saving"],
        start: async () => {
          finiteStarts += 1
        },
      },
      global: {
        from: "*",
        start: (_, { signal }) => {
          allSignals.push(signal)
        },
      },
    },
    states: {
      idle: { to: "working", on: { start: () => ({ _tag: "working", rev: 1, doc: "d1" }) } },
      working: {
        to: ["saving", "done"],
        on: {
          bump: (s) => ({ ...s, rev: s.rev + 1 }),
          switchDoc: (s, { doc }) => ({ ...s, doc }),
          save: (s) => ({ _tag: "saving", rev: s.rev, doc: s.doc }),
          finish: "done",
        },
        effect: {
          resetOn: "bump",
          start: () => {},
        },
      },
      saving: {
        to: ["working", "done"],
        invoke: (task) =>
          task({
            run: () => saveDeferred.promise,
            done: (s) => ({ _tag: "working", rev: s.rev, doc: s.doc }),
            fail: "done",
          }),
      },
      done: {},
    },
  })

  // Restored from `slot` directly into `working` starts scoped effects on subscribe.
  const running = actor(m, {
    slot: { load: () => ({ _tag: "working", rev: 1, doc: "d1" }), save: () => {} },
  })
  expect(scopedSignals).toHaveLength(0)

  const unsub1 = running.subscribe(() => {})
  expect(scopedSignals).toHaveLength(1)
  expect(allSignals).toHaveLength(1)
  expect(finiteStarts).toBe(1)
  expect(keyedDocs).toEqual(["d1"])

  // Same-tag `resetOn` event on per-state effect does NOT restart scoped effects, and finite scoped effect does NOT re-run.
  running.send("bump")
  expect(scopedSignals).toHaveLength(1)
  expect(scopedSignals[0]!.aborted).toBe(false)
  expect(finiteStarts).toBe(1)
  expect(keyedDocs).toEqual(["d1"])

  // Changing `key` restarts ONLY `docSync`, keeping `session` alive.
  running.send({ _tag: "switchDoc", doc: "d2" })
  expect(keyedDocs).toEqual(["d1", "d2"])
  expect(scopedSignals[0]!.aborted).toBe(false)

  // Moving `working -> saving` (inside `from`) keeps scoped effects alive while `invoke` runs;
  // `done` returning to `working` also keeps them alive.
  running.send("save")
  expect(scopedSignals).toHaveLength(1)
  expect(scopedSignals[0]!.aborted).toBe(false)
  saveDeferred.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "working", rev: 2, doc: "d2" })
  expect(scopedSignals).toHaveLength(1)
  expect(scopedSignals[0]!.aborted).toBe(false)
  expect(finiteStarts).toBe(1)
  expect(keyedDocs).toEqual(["d1", "d2"])

  // StrictMode unsubscribe + resubscribe aborts and restarts scoped effects cleanly.
  unsub1()
  expect(scopedSignals[0]!.aborted).toBe(true)
  expect(allSignals[0]!.aborted).toBe(true)

  const unsub2 = running.subscribe(() => {})
  expect(scopedSignals).toHaveLength(2)
  expect(scopedSignals[1]!.aborted).toBe(false)
  expect(allSignals).toHaveLength(2)
  expect(allSignals[1]!.aborted).toBe(false)

  // Leaving `from` (`working -> done`) aborts `session` while keeping `from: "*"` alive.
  running.send("finish")
  expect(scopedSignals[1]!.aborted).toBe(true)
  expect(allSignals[1]!.aborted).toBe(false)

  // `stop()` aborts `from: "*"`.
  running.stop()
  expect(allSignals[1]!.aborted).toBe(true)
  unsub2()
  void saveDeferred
})

test("scoped `effect` handles synchronous `send`/`stop` in `start` and shares `catch` / listener error routing", async () => {
  type S =
    | { readonly _tag: "a" }
    | { readonly _tag: "b" }
    | { readonly _tag: "failed"; readonly msg: string }
  type E = { readonly _tag: "go" } | { readonly _tag: "fail"; readonly msg: string }

  const started: Array<string> = []
  const m = machine<{ state: S; event: E }>()({
    initial: "a",
    effect: {
      first: {
        from: ["a"],
        start: (_, { send }) => {
          started.push("first")
          // Synchronously leaves `a` before `second` starts: `second` must NOT start.
          send("go")
        },
      },
      second: {
        from: ["a"],
        start: () => {
          started.push("second")
        },
      },
      failing: {
        from: ["b"],
        start: async () => {
          throw new Error("scoped boom")
        },
        catch: (error) => ({ _tag: "fail", msg: (error as Error).message }),
      },
    },
    states: {
      a: { to: "b", on: { go: "b" } },
      b: { to: "failed", on: { fail: (_, { msg }) => ({ _tag: "failed", msg }) } },
      failed: {},
    },
  })

  const running = actor(m)
  const failedP = running.waitFor("failed")
  const unsub = running.subscribe(() => {})
  const failedState = await failedP

  expect(started).toEqual(["first"])
  expect(failedState).toEqual({ _tag: "failed", msg: "scoped boom" })
  expect(running.get()).toEqual({ _tag: "failed", msg: "scoped boom" })
  unsub()
})

test("`after.ms` handles static `undefined`, `Infinity`, same-tag finite/Infinity transitions, invalid delays, and >32-bit chunking", () => {
  vi.useFakeTimers()

  // 1. Static `undefined` and `Infinity` skip scheduling across actor, pure `machine.after()`, and `/verify`.
  type S =
    | { readonly _tag: "staticUndef" }
    | { readonly _tag: "dyn"; readonly delay: number | undefined }
    | { readonly _tag: "done" }
  type E =
    | { readonly _tag: "toDyn"; readonly delay: number | undefined }
    | { readonly _tag: "set"; readonly delay: number | undefined }
  const m = machine<{ state: S; event: E }>()({
    initial: { _tag: "staticUndef" },
    states: {
      staticUndef: {
        to: ["dyn", "done"],
        on: { toDyn: (_, { delay }) => ({ _tag: "dyn", delay }) },
        after: { ms: undefined, to: () => ({ _tag: "done" }) },
      },
      dyn: {
        to: ["done"],
        on: { set: (_, { delay }) => ({ _tag: "dyn", delay }) },
        after: { ms: (s) => s.delay, to: () => ({ _tag: "done" }) },
      },
      done: { to: [] },
    },
  })

  expect(m.after({ _tag: "staticUndef" })).toEqual({ _tag: "ignored" })
  expect(m.after({ _tag: "dyn", delay: Infinity })).toEqual({ _tag: "ignored" })
  expect(m.after({ _tag: "dyn", delay: 100 })).toEqual({
    _tag: "entered",
    state: { _tag: "done" },
    outputs: [],
  })

  const running = actor(m)
  const unsub = running.subscribe(() => {})
  vi.advanceTimersByTime(10_000)
  expect(running.get()).toEqual({ _tag: "staticUndef" })

  // Finite -> Infinity clears the active timer; Infinity -> finite reschedules it.
  running.send({ _tag: "toDyn", delay: 500 })
  vi.advanceTimersByTime(300)
  running.send({ _tag: "set", delay: Infinity })
  vi.advanceTimersByTime(10_000)
  expect(running.get()).toEqual({ _tag: "dyn", delay: Infinity })

  running.send({ _tag: "set", delay: 200 })
  vi.advanceTimersByTime(199)
  expect(running.get()).toEqual({ _tag: "dyn", delay: 200 })
  vi.advanceTimersByTime(1)
  expect(running.get()).toEqual({ _tag: "done" })
  unsub()

  // 2. Negative and `NaN` delays throw `RangeError` without leaking listener or starting activities on `subscribe`.
  let activityStarted = 0
  const badDelayMachine = machine<{
    state: { readonly _tag: "a"; readonly delay: number } | { readonly _tag: "b" }
    event: { readonly _tag: "go" }
  }>()({
    initial: { _tag: "a", delay: -1 },
    states: {
      a: {
        to: "b",
        on: { go: "b" },
        effect: () => {
          activityStarted += 1
        },
        after: { ms: (s) => s.delay, to: "b" },
      },
      b: { to: [] },
    },
  })
  expect(() => badDelayMachine.after({ _tag: "a", delay: -1 })).toThrow(RangeError)
  expect(() => badDelayMachine.after({ _tag: "a", delay: Number.NaN })).toThrow(RangeError)

  const badActor = actor(badDelayMachine)
  const listenerCalls: Array<unknown> = []
  expect(() => badActor.subscribe((s) => listenerCalls.push(s))).toThrow(RangeError)
  expect(activityStarted).toBe(0)
  // Listener saw the initial sync snapshot before `ensureStarted()` threw, then was rolled back
  // and receives no subsequent transitions.
  expect(listenerCalls).toEqual([{ _tag: "a", delay: -1 }])
  badActor.send("go")
  expect(badActor.get()).toEqual({ _tag: "b" })
  expect(listenerCalls).toEqual([{ _tag: "a", delay: -1 }])

  // 3. Delays > 2_147_483_647 ms chunk cleanly instead of overflowing 32-bit setTimeout.
  const longDelay = 2_147_483_647 + 5_000
  const longMachine = machine<{
    state: { readonly _tag: "wait" } | { readonly _tag: "done" }
    event: { readonly _tag: "cancel" }
  }>()({
    initial: { _tag: "wait" },
    states: {
      wait: { to: ["done"], after: { ms: longDelay, to: () => ({ _tag: "done" }) } },
      done: { to: [] },
    },
  })
  const longActor = actor(longMachine)
  const unsubLong = longActor.subscribe(() => {})
  vi.advanceTimersByTime(2_147_483_647)
  expect(longActor.get()).toEqual({ _tag: "wait" })
  vi.advanceTimersByTime(4_999)
  expect(longActor.get()).toEqual({ _tag: "wait" })
  vi.advanceTimersByTime(1)
  expect(longActor.get()).toEqual({ _tag: "done" })
  unsubLong()
})
