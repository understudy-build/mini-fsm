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
  initial: { _tag: "idle" },
  on: {
    cancel: {
      from: ["paying", "confirming"],
      handle: () => ({ _tag: "idle" }),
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
            result === "challenged" ? { _tag: "confirming", invoice } : { _tag: "idle" },
          fail: (_, error, emit) => {
            emit({ _tag: "payFailed", error })
            return { _tag: "idle" }
          },
        }),
    },
    confirming: {
      to: ["idle", "redirecting"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.confirm(invoice, { signal }),
          done: ({ invoice }, result, emit) => {
            if (result._tag === "paid") return { _tag: "idle" }
            emit({ _tag: "redirect", url: result.url })
            return { _tag: "redirecting", invoice }
          },
          fail: (_, error, emit) => {
            emit({ _tag: "confirmFailed", error })
            return { _tag: "idle" }
          },
        }),
    },
    redirecting: {
      to: ["idle"],
      after: {
        ms: 5_000,
        to: () => ({ _tag: "idle" }),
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

test("debounced auto-save queue: `after.key` resets debounce, `invoke.key` preserves in-flight save, and `done` drains queued draft", async () => {
  vi.useFakeTimers()
  type AutoSave =
    | { readonly _tag: "idle" }
    | { readonly _tag: "editing"; readonly draft: string; readonly rev: number }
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
    initial: { _tag: "idle" },
    states: {
      idle: {
        to: ["editing"],
        on: { edit: (_, { draft }) => ({ _tag: "editing", draft, rev: 1 }) },
      },
      editing: {
        to: ["saving"],
        on: { edit: (s, { draft }) => ({ _tag: "editing", draft, rev: s.rev + 1 }) },
        after: {
          ms: 1_500,
          key: (s) => s.rev,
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
            done: (s) =>
              s.queued !== undefined ? { _tag: "saving", current: s.queued } : { _tag: "idle" },
            fail: (s) => ({ _tag: "failed", draft: s.queued ?? s.current }),
          }),
      },
      failed: {
        to: ["saving", "editing"],
        on: {
          retry: (s) => ({ _tag: "saving", current: s.draft }),
          edit: (_, { draft }) => ({ _tag: "editing", draft, rev: 1 }),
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
  // Second edit changes `rev`, resetting the 1500ms debounce timer.
  running.send({ _tag: "edit", draft: "ab" })
  vi.advanceTimersByTime(1_000)
  expect(running.get()).toEqual({ _tag: "editing", draft: "ab", rev: 2 })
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
        to: ["chaining"],
        invoke: (task) =>
          task({
            abortOnUnsubscribe: false,
            run: (_, { signal }) => {
              signals.push(signal)
              return first.promise
            },
            done: (_, __, emit) => {
              emit({ _tag: "saved" })
              return { _tag: "chaining" }
            },
            fail: () => ({ _tag: "chaining" }),
          }),
      },
      chaining: {
        to: [],
        invoke: (task) =>
          task({
            run: () => {
              chainStarts += 1
              return new Promise(() => {})
            },
            done: (s) => s,
            fail: (s) => s,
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
        to: ["done"],
        invoke: (task) =>
          task({
            abortOnUnsubscribe: false,
            run: (_, { signal }) => {
              captured = signal
              return p.promise
            },
            done: () => ({ _tag: "done" }),
            fail: () => ({ _tag: "done" }),
          }),
      },
      done: { to: [] },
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
            done: () => ({ _tag: "done" }),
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

test("`invoke.done` and `after` returning `state` refuse without infinite restarting", async () => {
  vi.useFakeTimers()
  let runs = 0
  let ticks = 0
  const m = machine<{ state: { readonly _tag: "loop" }; event: { readonly _tag: "noop" } }>()({
    initial: { _tag: "loop" },
    states: {
      loop: {
        to: [],
        invoke: (task) =>
          task({
            run: async () => {
              runs += 1
            },
            done: (s) => s,
            fail: (s) => s,
          }),
        after: {
          ms: 10,
          to: (s) => {
            ticks += 1
            return s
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
