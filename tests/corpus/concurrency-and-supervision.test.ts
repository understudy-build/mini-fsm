import { afterEach, expect, test, vi } from "vitest"

import { actor, machine } from "../../src/index.ts"
import { verify } from "../../src/verify.ts"

afterEach(() => {
  vi.useRealTimers()
})

// Corpus: original/compensation/itinerary.md
// Concurrent multi-`invoke` (`train`, `hotel`, `rental`) + `always` readiness/failure join +
// dynamic `items` cancellation fan-out + `detached: true` + `/verify` safety & liveness proof!
test("corpus `compensation/itinerary.md`: concurrent fan-out invokes, `always` join, `each` cancellation, and `/verify`", async () => {
  type SlotStatus =
    | { readonly _tag: "pending" }
    | { readonly _tag: "confirmed"; readonly ref: string }
    | { readonly _tag: "failed" }

  type Itinerary =
    | { readonly _tag: "idle" }
    | {
        readonly _tag: "booking"
        readonly train: SlotStatus
        readonly hotel: SlotStatus
        readonly rental: SlotStatus
      }
    | { readonly _tag: "cancelling"; readonly toCancel: ReadonlyArray<string> }
    | { readonly _tag: "confirmed"; readonly refs: ReadonlyArray<string> }
    | { readonly _tag: "cancelled" }

  type ItineraryEvent = { readonly _tag: "book" } | { readonly _tag: "cancel" }

  type Deps = {
    readonly book: (kind: "train" | "hotel" | "rental", signal: AbortSignal) => Promise<string>
    readonly cancelRef: (ref: string, signal: AbortSignal) => Promise<void>
  }

  const confirmedRefs = (s: {
    readonly train: SlotStatus
    readonly hotel: SlotStatus
    readonly rental: SlotStatus
  }) =>
    [s.train, s.hotel, s.rental].flatMap((slot) => (slot._tag === "confirmed" ? [slot.ref] : []))

  const itineraryMachine = machine<{
    state: Itinerary
    event: ItineraryEvent
    deps: Deps
  }>()({
    initial: { _tag: "idle" },
    invoke: {
      train: (task) =>
        task({
          from: ["booking"],
          when: (s) => s.train._tag === "pending",
          run: (_, { deps, signal }) => deps.book("train", signal),
          done: (_, ref) => ({ train: { _tag: "confirmed", ref } }),
          fail: () => ({ train: { _tag: "failed" } }),
        }),
      hotel: (task) =>
        task({
          from: ["booking"],
          when: (s) => s.hotel._tag === "pending",
          run: (_, { deps, signal }) => deps.book("hotel", signal),
          done: (_, ref) => ({ hotel: { _tag: "confirmed", ref } }),
          fail: () => ({ hotel: { _tag: "failed" } }),
        }),
      rental: (task) =>
        task({
          from: ["booking"],
          when: (s) => s.rental._tag === "pending",
          run: (_, { deps, signal }) => deps.book("rental", signal),
          done: (_, ref) => ({ rental: { _tag: "confirmed", ref } }),
          fail: () => ({ rental: { _tag: "failed" } }),
        }),
      cancelRefs: (task) =>
        task({
          from: ["cancelling"],
          items: (s) => s.toCancel,
          key: (ref) => ref,
          run: (ref, _s, { deps, signal }) => deps.cancelRef(ref, signal),
          done: (s, _, ref) => ({ toCancel: s.toCancel.filter((r) => r !== ref) }),
          fail: (s, _, ref) => ({ toCancel: s.toCancel.filter((r) => r !== ref) }),
        }),
    },
    states: {
      idle: {
        to: ["booking"],
        on: {
          book: () => ({
            _tag: "booking",
            train: { _tag: "pending" },
            hotel: { _tag: "pending" },
            rental: { _tag: "pending" },
          }),
        },
      },
      booking: {
        to: ["confirmed", "cancelling"],
        on: {
          cancel: (s) => ({ _tag: "cancelling", toCancel: confirmedRefs(s) }),
        },
        always: (s) => {
          if (
            s.train._tag === "confirmed" &&
            s.hotel._tag === "confirmed" &&
            s.rental._tag === "confirmed"
          ) {
            return { _tag: "confirmed", refs: [s.train.ref, s.hotel.ref, s.rental.ref] }
          }
          if (
            s.train._tag === "failed" ||
            s.hotel._tag === "failed" ||
            s.rental._tag === "failed"
          ) {
            return { _tag: "cancelling", toCancel: confirmedRefs(s) }
          }
        },
      },
      cancelling: {
        to: ["cancelled"],
        detached: true,
        always: (s) => (s.toCancel.length === 0 ? { _tag: "cancelled" } : undefined),
      },
      confirmed: { to: [] },
      cancelled: { to: [] },
    },
  })

  // Runtime Replay Mixed: confirm train, reject hotel -> aborts rental & cancels train even after unmount!
  const trainP = Promise.withResolvers<string>()
  const hotelP = Promise.withResolvers<string>()
  const rentalP = Promise.withResolvers<string>()
  const cancelTrainP = Promise.withResolvers<void>()
  const bookSignals: Record<string, AbortSignal> = {}
  const cancelledCalls: Array<string> = []

  const running = actor(itineraryMachine, {
    deps: {
      book: (kind, signal) => {
        bookSignals[kind] = signal
        return kind === "train"
          ? trainP.promise
          : kind === "hotel"
            ? hotelP.promise
            : rentalP.promise
      },
      cancelRef: (ref) => {
        cancelledCalls.push(ref)
        return cancelTrainP.promise
      },
    },
  })

  const unsub = running.subscribe(() => {})
  running.send("book")
  expect(Object.keys(bookSignals).toSorted()).toEqual(["hotel", "rental", "train"])

  trainP.resolve("TR-1")
  await Promise.resolve()
  hotelP.reject(new Error("sold out"))
  await Promise.resolve()
  await Promise.resolve()

  // Hotel failure triggered `always` -> `cancelling` (`["TR-1"]`) and aborted in-flight `rental`!
  expect(running.get()).toEqual({ _tag: "cancelling", toCancel: ["TR-1"] })
  expect(bookSignals["rental"]?.aborted).toBe(true)
  expect(cancelledCalls).toEqual(["TR-1"])

  // Late rental resolution after abort is dropped; unmount keeps `detached: true` cancelling alive!
  rentalP.resolve("RN-1")
  unsub()
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "cancelling", toCancel: ["TR-1"] })

  cancelTrainP.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(running.get()).toEqual({ _tag: "cancelled" })

  // `/verify` exhaustively explores ALL concurrent booking/failure/cancel interleavings!
  const report = verify(itineraryMachine, {
    events: ["book", "cancel"],
    invokes: {
      train: { done: ["TR-1"] },
      hotel: { done: ["HT-1"] },
      rental: { done: ["RN-1"] },
      cancelRefs: {},
    },
    eventually: {
      "always settles to confirmed or cancelled": (s) =>
        s._tag === "confirmed" || s._tag === "cancelled",
    },
  })
  expect(report._tag).toBe("verified")
})

// Corpus: communications/outbox.md
// Dynamic `each` `at` hold timers + dynamic `each` per-conversation serialized posting queues +
// predicate-scoped `when` unload guard + headless `start: true`!
test("corpus `communications/outbox.md`: dynamic N hold timers, parallel per-conversation queues, and `when` unload guard", async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)

  type Hold = {
    readonly id: string
    readonly conv: string
    readonly text: string
    readonly expiresAt: number
  }
  type QueuedPost = { readonly id: string; readonly conv: string; readonly text: string }
  type Outbox = {
    readonly _tag: "active"
    readonly holds: ReadonlyArray<Hold>
    readonly queues: Readonly<Record<string, ReadonlyArray<QueuedPost>>>
    readonly restored: ReadonlyArray<{
      readonly conv: string
      readonly text: string
      readonly error?: string
    }>
  }
  type OutboxEvent =
    | {
        readonly _tag: "hold"
        readonly id: string
        readonly conv: string
        readonly text: string
        readonly now: number
      }
    | { readonly _tag: "undoLatest" }
    | {
        readonly _tag: "sendImmediate"
        readonly id: string
        readonly conv: string
        readonly text: string
      }

  const activeHeads = (queues: Readonly<Record<string, ReadonlyArray<QueuedPost>>>) =>
    Object.values(queues).flatMap((q) => (q[0] ? [q[0]] : []))

  const enqueuePost = (
    queues: Readonly<Record<string, ReadonlyArray<QueuedPost>>>,
    post: QueuedPost,
  ): Readonly<Record<string, ReadonlyArray<QueuedPost>>> => ({
    ...queues,
    [post.conv]: [...(queues[post.conv] ?? []), post],
  })

  const popHead = (
    queues: Readonly<Record<string, ReadonlyArray<QueuedPost>>>,
    conv: string,
  ): Readonly<Record<string, ReadonlyArray<QueuedPost>>> => {
    const rest = (queues[conv] ?? []).slice(1)
    if (rest.length > 0) return { ...queues, [conv]: rest }
    const copy = { ...queues }
    delete copy[conv]
    return copy
  }

  let unloadActive = false
  const inFlight = new Map<string, PromiseWithResolvers<void>>()
  const postOrder: Array<string> = []

  const outboxMachine = machine<{
    state: Outbox
    event: OutboxEvent
    deps: {
      readonly post: (msg: QueuedPost, signal: AbortSignal) => Promise<void>
      readonly bindUnload: (signal: AbortSignal) => void
    }
  }>()({
    initial: { _tag: "active", holds: [], queues: {}, restored: [] },
    after: {
      holdExpiry: (each) =>
        each({
          from: ["active"],
          items: (s) => s.holds,
          key: (h) => h.id,
          at: (h) => h.expiresAt,
          to: (s, h) => ({
            holds: s.holds.filter((x) => x.id !== h.id),
            queues: enqueuePost(s.queues, { id: h.id, conv: h.conv, text: h.text }),
          }),
        }),
    },
    invoke: {
      deliver: (task) =>
        task({
          from: ["active"],
          items: (s) => activeHeads(s.queues),
          key: (msg) => msg.id,
          run: (msg, _s, { deps, signal }) => deps.post(msg, signal),
          done: (s, _, msg) => ({ queues: popHead(s.queues, msg.conv) }),
          fail: (s, err, msg) => ({
            queues: popHead(s.queues, msg.conv),
            restored: [
              ...s.restored,
              { conv: msg.conv, text: msg.text, error: (err as Error).message },
            ],
          }),
        }),
    },
    run: {
      unloadGuard: {
        from: ["active"],
        when: (s) => s.holds.length > 0,
        start: (_, { deps, signal }) => deps.bindUnload(signal),
      },
    },
    states: {
      active: {
        to: [],
        on: {
          hold: (s, { id, conv, text, now }) => ({
            ...s,
            holds: [...s.holds, { id, conv, text, expiresAt: now + 5_000 }],
          }),
          undoLatest: (s) => {
            const latest = s.holds.at(-1)
            if (!latest) return s
            return {
              ...s,
              holds: s.holds.slice(0, -1),
              restored: [...s.restored, { conv: latest.conv, text: latest.text }],
            }
          },
          sendImmediate: (s, { id, conv, text }) => {
            const flushed = s.holds.filter((h) => h.conv === conv)
            let queues = s.queues
            for (const h of flushed)
              queues = enqueuePost(queues, { id: h.id, conv: h.conv, text: h.text })
            queues = enqueuePost(queues, { id, conv, text })
            return {
              ...s,
              holds: s.holds.filter((h) => h.conv !== conv),
              queues,
            }
          },
        },
      },
    },
  })

  const coordinator = actor(outboxMachine, {
    start: true,
    deps: {
      post: (msg) => {
        postOrder.push(msg.id)
        const p = Promise.withResolvers<void>()
        inFlight.set(msg.id, p)
        return p.promise
      },
      bindUnload: (signal) => {
        unloadActive = true
        signal.addEventListener("abort", () => {
          unloadActive = false
        })
      },
    },
  })

  // Replay Independent: hold A at 0s, hold B at 2s -> unload guard active, independent expiry at 5s & 7s!
  coordinator.send({ _tag: "hold", id: "A1", conv: "A", text: "hi A", now: 0 })
  expect(unloadActive).toBe(true)
  vi.advanceTimersByTime(2_000)
  coordinator.send({ _tag: "hold", id: "B1", conv: "B", text: "hi B", now: 2_000 })

  vi.advanceTimersByTime(3_000) // t=5s: A1 posts, B1 still held -> unload guard STILL active
  expect(postOrder).toEqual(["A1"])
  expect(unloadActive).toBe(true)

  vi.advanceTimersByTime(2_000) // t=7s: B1 posts concurrently with pending A1, unload guard ends!
  expect(postOrder).toEqual(["A1", "B1"])
  expect(unloadActive).toBe(false)

  // Replay Ordered: hold two replies for A and send immediate note -> strictly serialized behind A1!
  coordinator.send({ _tag: "hold", id: "A2", conv: "A", text: "r2", now: 7_000 })
  coordinator.send({ _tag: "hold", id: "A3", conv: "A", text: "r3", now: 7_000 })
  coordinator.send({ _tag: "sendImmediate", id: "A4", conv: "A", text: "note" })
  // A2, A3, A4 wait behind still-pending A1!
  expect(postOrder).toEqual(["A1", "B1"])

  inFlight.get("A1")!.reject(new Error("net"))
  await Promise.resolve()
  await Promise.resolve()
  expect(postOrder).toEqual(["A1", "B1", "A2"])
  expect(coordinator.get().restored).toEqual([{ conv: "A", text: "hi A", error: "net" }])

  inFlight.get("A2")!.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(postOrder).toEqual(["A1", "B1", "A2", "A3"])
  coordinator.stop()
})

// Corpus: original/supervision/downloads.md
// Dynamic `each` `run` keyed by `${id}:${attempt}` eliminates the Overlap stale-abort bug by construction!
test("corpus `supervision/downloads.md`: dynamic `each` `run` fences overlapping pause/resume stale callbacks", () => {
  type Item =
    | {
        readonly _tag: "downloading"
        readonly id: string
        readonly bytes: number
        readonly attempt: number
      }
    | {
        readonly _tag: "paused"
        readonly id: string
        readonly bytes: number
        readonly attempt: number
      }
    | { readonly _tag: "done"; readonly id: string; readonly bytes: number }

  type Shelf = { readonly _tag: "active"; readonly items: Readonly<Record<string, Item>> }
  type ShelfEvent =
    | { readonly _tag: "chunk"; readonly id: string; readonly n: number }
    | { readonly _tag: "pause"; readonly id: string }
    | { readonly _tag: "resume"; readonly id: string }
    | { readonly _tag: "abortAck"; readonly id: string }

  const handles: Array<{
    readonly key: string
    readonly send: (e: ShelfEvent) => void
    readonly signal: AbortSignal
  }> = []

  const shelfMachine = machine<{ state: Shelf; event: ShelfEvent }>()({
    initial: {
      _tag: "active",
      items: {
        A: { _tag: "downloading", id: "A", bytes: 0, attempt: 1 },
        B: { _tag: "downloading", id: "B", bytes: 0, attempt: 1 },
      },
    },
    run: {
      transfers: (each) =>
        each({
          from: ["active"],
          items: (s) => Object.values(s.items).filter((i) => i._tag === "downloading"),
          key: (item) => `${item.id}:${item.attempt}`,
          start: (item, _s, { send, signal }) => {
            handles.push({ key: `${item.id}:${item.attempt}`, send, signal })
          },
        }),
    },
    states: {
      active: {
        to: [],
        on: {
          chunk: (s, { id, n }) => {
            const cur = s.items[id]
            if (!cur || cur._tag !== "downloading") return s
            const bytes = cur.bytes + n
            return {
              ...s,
              items: {
                ...s.items,
                [id]: bytes >= 100 ? { _tag: "done", id, bytes: 100 } : { ...cur, bytes },
              },
            }
          },
          pause: (s, { id }) => {
            const cur = s.items[id]
            if (!cur || cur._tag !== "downloading") return s
            return {
              ...s,
              items: {
                ...s.items,
                [id]: { _tag: "paused", id, bytes: cur.bytes, attempt: cur.attempt },
              },
            }
          },
          resume: (s, { id }) => {
            const cur = s.items[id]
            if (!cur || cur._tag !== "paused") return s
            return {
              ...s,
              items: {
                ...s.items,
                [id]: { _tag: "downloading", id, bytes: cur.bytes, attempt: cur.attempt + 1 },
              },
            }
          },
          abortAck: (s, { id }) => {
            const cur = s.items[id]
            if (!cur || cur._tag !== "downloading") return s
            return {
              ...s,
              items: {
                ...s.items,
                [id]: { _tag: "paused", id, bytes: cur.bytes, attempt: cur.attempt },
              },
            }
          },
        },
      },
    },
  })

  const shelf = actor(shelfMachine, { start: true })
  const a1 = handles.find((h) => h.key === "A:1")!
  const b1 = handles.find((h) => h.key === "B:1")!

  a1.send({ _tag: "chunk", id: "A", n: 40 })
  shelf.send({ _tag: "pause", id: "A" })
  expect(a1.signal.aborted).toBe(true)
  expect(b1.signal.aborted).toBe(false)

  // Replay Overlap: resume A BEFORE A:1's stale abortAck arrives!
  shelf.send({ _tag: "resume", id: "A" })
  const a2 = handles.find((h) => h.key === "A:2")!
  expect(a2.signal.aborted).toBe(false)

  // Stale abortAck from A:1's scoped `send` is automatically dropped!
  a1.send({ _tag: "abortAck", id: "A" })
  expect(shelf.get().items["A"]).toEqual({ _tag: "downloading", id: "A", bytes: 40, attempt: 2 })

  a2.send({ _tag: "chunk", id: "A", n: 60 })
  expect(shelf.get().items["A"]).toEqual({ _tag: "done", id: "A", bytes: 100 })
  shelf.stop()
})

// Corpus: original/supervision/extensions.md & original/coordination/lease.md
// Same-tag `after` NEVER aborts a healthy coexisting `run` or `invoke`, and child actor supervision
// via `actor({ start: true, signal })` cleanly isolates & shuts down child lifecycles!
test("corpus `supervision/extensions.md` & `coordination/lease.md`: same-tag `after` preserves live `run` & `invoke`", async () => {
  vi.useFakeTimers()

  // 1. extensions.md: 60s healthy `after` resets crashCount WITHOUT killing the running extension process!
  type Ext =
    | { readonly _tag: "running"; readonly crashes: number }
    | { readonly _tag: "backoff"; readonly crashes: number }
    | { readonly _tag: "disabled" }
  type ExtEvent = { readonly _tag: "crash" } | { readonly _tag: "disable" }

  const procSignals: Array<AbortSignal> = []
  const extMachine = machine<{ state: Ext; event: ExtEvent }>()({
    initial: { _tag: "running", crashes: 0 },
    states: {
      running: {
        to: ["backoff", "disabled"],
        on: {
          crash: (s) =>
            s.crashes + 1 >= 3 ? { _tag: "disabled" } : { _tag: "backoff", crashes: s.crashes + 1 },
          disable: () => ({ _tag: "disabled" }),
        },
        run: (_, { signal }) => {
          procSignals.push(signal)
        },
        after: {
          ms: (s) => (s.crashes > 0 ? 60_000 : undefined),
          to: () => ({ _tag: "running", crashes: 0 }),
        },
      },
      backoff: {
        to: ["running", "disabled"],
        on: { disable: () => ({ _tag: "disabled" }) },
        after: {
          ms: (s) => s.crashes * 1_000,
          to: (s) => ({ _tag: "running", crashes: s.crashes }),
        },
      },
      disabled: { to: [] },
    },
  })

  const parentController = new AbortController()
  const ext = actor(extMachine, { start: true, signal: parentController.signal })
  expect(procSignals).toHaveLength(1)

  // Replay Healthy: crash once, wait 1s restart, run healthy for 60s -> crashes resets to 0 WITHOUT restarting process!
  ext.send("crash")
  expect(procSignals[0]!.aborted).toBe(true)
  vi.advanceTimersByTime(1_000)
  expect(ext.get()).toEqual({ _tag: "running", crashes: 1 })
  expect(procSignals).toHaveLength(2)

  vi.advanceTimersByTime(60_000)
  expect(ext.get()).toEqual({ _tag: "running", crashes: 0 })
  expect(procSignals).toHaveLength(2)
  expect(procSignals[1]!.aborted).toBe(false)

  // Replay Disable: crash, disable during backoff -> pending restart timer is cancelled!
  ext.send("crash")
  ext.send("disable")
  vi.advanceTimersByTime(10_000)
  expect(ext.get()).toEqual({ _tag: "disabled" })

  // Parent signal aborts child actor cleanly.
  parentController.abort()
  expect(ext.stopped).toBe(true)

  // 2. coordination/lease.md: 10s periodic lease renewal `after` does NOT abort coexisting render `invoke`!
  type Job = { readonly _tag: "rendering"; readonly renewals: number } | { readonly _tag: "done" }
  const renderP = Promise.withResolvers<string>()
  let renderStarts = 0
  let renderSignal: AbortSignal | undefined

  const leaseMachine = machine<{ state: Job; event: { readonly _tag: "noop" } }>()({
    initial: { _tag: "rendering", renewals: 0 },
    states: {
      rendering: {
        to: ["done"],
        invoke: (task) =>
          task({
            run: (_, { signal }) => {
              renderStarts += 1
              renderSignal = signal
              return renderP.promise
            },
            done: () => ({ _tag: "done" }),
            fail: () => ({ _tag: "done" }),
          }),
        after: {
          ms: 10_000,
          to: (s) => ({ _tag: "rendering", renewals: s.renewals + 1 }),
        },
      },
      done: { to: [] },
    },
  })

  const job = actor(leaseMachine, { start: true })
  vi.advanceTimersByTime(25_000)
  expect(job.get()).toEqual({ _tag: "rendering", renewals: 2 })
  expect(renderStarts).toBe(1)
  expect(renderSignal?.aborted).toBe(false)

  renderP.resolve("rendered")
  await Promise.resolve()
  expect(job.get()).toEqual({ _tag: "done" })
  job.stop()
})

// Corpus: original/supervision/pipeline.md
// Reverse-order teardown & forward-order restart (`rest_for_one`) via keyed scoped `run`s!
test("corpus `supervision/pipeline.md`: `rest_for_one` reverse teardown and forward restart with keyed scoped `run`s", () => {
  type Pipe = {
    readonly _tag: "running"
    readonly dec: number
    readonly tr: number
    readonly fmt: number
  }
  type PipeEvent =
    | { readonly _tag: "crashFormatter" }
    | { readonly _tag: "crashTranscriber" }
    | { readonly _tag: "crashDecoder" }

  const trace: Array<string> = []

  const pipeMachine = machine<{ state: Pipe; event: PipeEvent }>()({
    initial: { _tag: "running", dec: 1, tr: 1, fmt: 1 },
    run: {
      decoder: {
        from: ["running"],
        key: (s) => s.dec,
        start: (s, { signal }) => {
          trace.push(`start:dec:${s.dec}`)
          signal.addEventListener("abort", () => trace.push(`stop:dec:${s.dec}`))
        },
      },
      transcriber: {
        from: ["running"],
        key: (s) => `${s.dec}:${s.tr}`,
        start: (s, { signal }) => {
          trace.push(`start:tr:${s.dec}:${s.tr}`)
          signal.addEventListener("abort", () => trace.push(`stop:tr:${s.dec}:${s.tr}`))
        },
      },
      formatter: {
        from: ["running"],
        key: (s) => `${s.dec}:${s.tr}:${s.fmt}`,
        start: (s, { signal }) => {
          trace.push(`start:fmt:${s.dec}:${s.tr}:${s.fmt}`)
          signal.addEventListener("abort", () => trace.push(`stop:fmt:${s.dec}:${s.tr}:${s.fmt}`))
        },
      },
    },
    states: {
      running: {
        to: [],
        on: {
          crashFormatter: (s) => ({ ...s, fmt: s.fmt + 1 }),
          crashTranscriber: (s) => ({ ...s, tr: s.tr + 1, fmt: 1 }),
          crashDecoder: (s) => ({ ...s, dec: s.dec + 1, tr: 1, fmt: 1 }),
        },
      },
    },
  })

  const pipe = actor(pipeMachine, { start: true })
  expect(trace).toEqual(["start:dec:1", "start:tr:1:1", "start:fmt:1:1:1"])

  // Replay Middle: crash transcriber -> formatter stops FIRST, then transcriber; restarts forward!
  trace.length = 0
  pipe.send("crashTranscriber")
  expect(trace).toEqual(["stop:fmt:1:1:1", "stop:tr:1:1", "start:tr:1:2", "start:fmt:1:2:1"])

  // Replay Head: crash decoder -> formatter, transcriber, decoder stop in exact reverse order!
  trace.length = 0
  pipe.send("crashDecoder")
  expect(trace).toEqual([
    "stop:fmt:1:2:1",
    "stop:tr:1:2",
    "stop:dec:1",
    "start:dec:2",
    "start:tr:2:1",
    "start:fmt:2:1:1",
  ])
  pipe.stop()
})

// Corpus: replication/delete.md & shopping/scan.md
// Multi-step `detached: true` pipeline (`deleting -> verifying -> refreshing`) surviving unmount!
test("corpus `replication/delete.md`: multi-step `detached: true` pipeline finishes after unmount", async () => {
  type Del =
    | { readonly _tag: "idle" }
    | { readonly _tag: "deleting" }
    | { readonly _tag: "verifying" }
    | { readonly _tag: "refreshing" }
    | { readonly _tag: "done" }

  const steps: Array<string> = []
  const delP = Promise.withResolvers<void>()
  const verP = Promise.withResolvers<void>()
  const refP = Promise.withResolvers<void>()

  const delMachine = machine<{
    state: Del
    event: { readonly _tag: "confirm" }
    output: { readonly _tag: "completed" }
  }>()({
    initial: { _tag: "idle" },
    states: {
      idle: { to: ["deleting"], on: { confirm: () => ({ _tag: "deleting" }) } },
      deleting: {
        to: ["verifying"],
        detached: true,
        invoke: (task) =>
          task({
            run: () => {
              steps.push("delete")
              return delP.promise
            },
            done: () => ({ _tag: "verifying" }),
            fail: () => ({ _tag: "verifying" }),
          }),
      },
      verifying: {
        to: ["refreshing"],
        detached: true,
        invoke: (task) =>
          task({
            run: () => {
              steps.push("verify")
              return verP.promise
            },
            done: () => ({ _tag: "refreshing" }),
            fail: () => ({ _tag: "refreshing" }),
          }),
      },
      refreshing: {
        to: ["done"],
        detached: true,
        invoke: (task) =>
          task({
            run: () => {
              steps.push("refresh")
              return refP.promise
            },
            done: (_, __, emit) => {
              emit({ _tag: "completed" })
              return { _tag: "done" }
            },
            fail: () => ({ _tag: "done" }),
          }),
      },
      done: { to: [] },
    },
  })

  const outputs: Array<{ readonly subscribed: boolean }> = []
  const running = actor(delMachine, {
    onOutput: { completed: (_, meta) => outputs.push(meta) },
  })
  const unsub = running.subscribe(() => {})
  const settled = running.waitFor((r) => r.step._tag === "entered" && r.step.state._tag === "done")

  running.send("confirm")
  // Dialog unmounts mid-delete: ALL THREE detached stages must run to completion!
  unsub()
  delP.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(running.get()._tag).toBe("verifying")

  verP.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(running.get()._tag).toBe("refreshing")

  refP.resolve()
  await settled
  expect(running.get()._tag).toBe("done")
  expect(steps).toEqual(["delete", "verify", "refresh"])
  expect(outputs).toEqual([{ subscribed: false }])
})

// Corpus: shopping/scan.md & controls/search.md
// 1. Concurrent 470ms focus-hop timer + async image preload invoke + 220ms fade timer (zero cross-clobbering).
// 2. Concurrent `fetchSelected` and `search` scoped invokes with independent `key` cancellation.
test("corpus `shopping/scan.md` & `controls/search.md`: concurrent timers + keyed invokes without cross-clobbering", async () => {
  vi.useFakeTimers()

  // 1. shopping/scan.md
  type Scan = {
    readonly _tag: "scanning"
    readonly focusIndex: number
    readonly swap:
      | { readonly _tag: "idle" }
      | { readonly _tag: "preloading"; readonly url: string }
      | { readonly _tag: "fading"; readonly url: string }
    readonly tiles: ReadonlyArray<string>
  }
  const preload = Promise.withResolvers<string>()
  let preloadSignal: AbortSignal | undefined

  const scanMachine = machine<{
    state: Scan
    event: { readonly _tag: "swap"; readonly url: string }
    deps: { readonly preload: (url: string, signal: AbortSignal) => Promise<string> }
  }>()({
    initial: { _tag: "scanning", focusIndex: 0, swap: { _tag: "idle" }, tiles: ["img0"] },
    after: {
      focusTour: {
        from: ["scanning"],
        ms: 470,
        to: (s) => ({ focusIndex: (s.focusIndex + 1) % 6 }),
      },
      fadeDone: {
        from: ["scanning"],
        when: (s) => s.swap._tag === "fading",
        ms: 220,
        to: (s) =>
          s.swap._tag === "fading" ? { swap: { _tag: "idle" }, tiles: [s.swap.url] } : undefined,
      },
    },
    invoke: {
      preloadImage: (task) =>
        task({
          from: ["scanning"],
          when: (s) => s.swap._tag === "preloading",
          key: (s) => (s.swap._tag === "preloading" ? s.swap.url : ""),
          run: (s, { deps, signal }) => {
            preloadSignal = signal
            return deps.preload(s.swap._tag === "preloading" ? s.swap.url : "", signal)
          },
          done: (_, url) => ({ swap: { _tag: "fading", url } }),
          fail: () => ({ swap: { _tag: "idle" } }),
        }),
    },
    states: {
      scanning: {
        to: [],
        on: {
          swap: (s, { url }) => ({ ...s, swap: { _tag: "preloading", url } }),
        },
      },
    },
  })

  const scan = actor(scanMachine, {
    start: true,
    deps: { preload: () => preload.promise },
  })
  scan.send({ _tag: "swap", url: "img1" })
  // Focus tour ticks at 470ms MUST NOT abort the in-flight image preload!
  vi.advanceTimersByTime(470)
  expect(scan.get().focusIndex).toBe(1)
  expect(preloadSignal?.aborted).toBe(false)

  preload.resolve("img1")
  await Promise.resolve()
  expect(scan.get().swap).toEqual({ _tag: "fading", url: "img1" })
  // Another focus tour tick at 220ms fade completes tile swap cleanly!
  vi.advanceTimersByTime(220)
  expect(scan.get().swap).toEqual({ _tag: "idle" })
  expect(scan.get().tiles).toEqual(["img1"])
  scan.stop()

  // 2. controls/search.md: independent `fetchSelected` & `search` invokes
  type Picker = {
    readonly _tag: "open"
    readonly selectedId?: string
    readonly selectedLabel?: string
    readonly query: string
    readonly results: ReadonlyArray<string>
  }
  const selSignals: Array<AbortSignal> = []
  const searchSignals: Array<AbortSignal> = []
  const selP = Promise.withResolvers<string>()
  const searchP1 = Promise.withResolvers<ReadonlyArray<string>>()
  const searchP2 = Promise.withResolvers<ReadonlyArray<string>>()

  const pickerMachine = machine<{
    state: Picker
    event: { readonly _tag: "query"; readonly q: string }
  }>()({
    initial: { _tag: "open", selectedId: "id-1", query: "a", results: [] },
    invoke: {
      fetchSelected: (task) =>
        task({
          from: ["open"],
          when: (s) => s.selectedId !== undefined && s.selectedLabel === undefined,
          key: (s) => s.selectedId,
          run: (_, { signal }) => {
            selSignals.push(signal)
            return selP.promise
          },
          done: (_, label) => ({ selectedLabel: label }),
          fail: () => ({ selectedLabel: "missing" }),
        }),
      search: (task) =>
        task({
          from: ["open"],
          key: (s) => s.query,
          run: (s, { signal }) => {
            searchSignals.push(signal)
            return s.query === "a" ? searchP1.promise : searchP2.promise
          },
          done: (_, results) => ({ results }),
          fail: () => ({ results: [] }),
        }),
    },
    states: {
      open: { to: [], on: { query: (s, { q }) => ({ ...s, query: q }) } },
    },
  })

  const picker = actor(pickerMachine, { start: true })
  // Typing a new query aborts ONLY `search`, keeping `fetchSelected` alive!
  picker.send({ _tag: "query", q: "ab" })
  expect(searchSignals[0]!.aborted).toBe(true)
  expect(selSignals[0]!.aborted).toBe(false)

  selP.resolve("Action One")
  searchP2.resolve(["ab-1"])
  await Promise.resolve()
  await Promise.resolve()
  expect(picker.get()).toMatchObject({ selectedLabel: "Action One", results: ["ab-1"] })
  picker.stop()
})

// Corpus: communications/attachments.md & operations/activity-log.md
// Per-state object-form `run: { start, key, when }` + coexisting conditional heartbeat `after`!
test("corpus `communications/attachments.md` & `operations/activity-log.md`: keyed per-state `run` & conditional heartbeat `after`", () => {
  vi.useFakeTimers()

  // 1. attachments.md: per-state `run` keyed by active upload ID ignores removal of queued files!
  type Uploads = {
    readonly _tag: "uploading"
    readonly queue: ReadonlyArray<string>
  }
  const uploadSignals: Record<string, AbortSignal> = {}
  const uploadsMachine = machine<{
    state: Uploads
    event: { readonly _tag: "remove"; readonly id: string }
  }>()({
    initial: { _tag: "uploading", queue: ["f1", "f2", "f3"] },
    states: {
      uploading: {
        to: [],
        on: { remove: (s, { id }) => ({ ...s, queue: s.queue.filter((x) => x !== id) }) },
        run: {
          when: (s) => s.queue.length > 0,
          key: (s) => s.queue[0],
          start: (s, { signal }) => {
            uploadSignals[s.queue[0]!] = signal
          },
        },
      },
    },
  })

  const u = actor(uploadsMachine, { start: true })
  expect(uploadSignals["f1"]?.aborted).toBe(false)
  // Removing queued `f2` keeps `f1` running!
  u.send({ _tag: "remove", id: "f2" })
  expect(uploadSignals["f1"]?.aborted).toBe(false)
  // Removing active `f1` aborts `f1` and starts `f3`!
  u.send({ _tag: "remove", id: "f1" })
  expect(uploadSignals["f1"]?.aborted).toBe(true)
  expect(uploadSignals["f3"]?.aborted).toBe(false)
  u.stop()

  // 2. activity-log.md: `after.when` pauses 5m heartbeat while hidden and resumes on visible without killing `run`!
  type Recorder = { readonly _tag: "active"; readonly visible: boolean; readonly beats: number }
  let listenerStarts = 0
  const recMachine = machine<{
    state: Recorder
    event: { readonly _tag: "hide" } | { readonly _tag: "show" }
  }>()({
    initial: { _tag: "active", visible: true, beats: 0 },
    states: {
      active: {
        to: [],
        on: {
          hide: (s) => ({ ...s, visible: false }),
          show: (s) => ({ ...s, visible: true }),
        },
        run: () => {
          listenerStarts += 1
        },
        after: {
          when: (s) => s.visible,
          ms: 300_000,
          to: (s) => ({ ...s, beats: s.beats + 1 }),
        },
      },
    },
  })

  const rec = actor(recMachine, { start: true })
  vi.advanceTimersByTime(300_000)
  expect(rec.get().beats).toBe(1)
  expect(listenerStarts).toBe(1) // Heartbeat did NOT abort/restart lifecycle `run`!

  rec.send("hide")
  vi.advanceTimersByTime(600_000)
  expect(rec.get().beats).toBe(1) // Paused while hidden!

  rec.send("show")
  vi.advanceTimersByTime(300_000)
  expect(rec.get().beats).toBe(2) // Resumed cleanly on refocus!
  expect(listenerStarts).toBe(1)
  rec.stop()
})
