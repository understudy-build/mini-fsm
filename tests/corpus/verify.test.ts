import { expect, test } from "vitest"

import { replay, verify } from "../../src/verify.ts"
import { actor, withWork, after, invoke, type Emit, type StepRecord } from "../../src/work.ts"

const machine = withWork({ after, invoke })

// original/coordination/barrier.md. First reproduce the count-based join, then
// require one distinct page per slot. Failure still waits for the deadline.
const requested = [1, 2, 3] as const
type Page = (typeof requested)[number]
type Delivery =
  | { readonly _tag: "page"; readonly page: Page }
  | { readonly _tag: "failed"; readonly page: Page }
type Open = {
  readonly _tag: "open"
  readonly received: ReadonlyArray<Page>
  readonly failed: ReadonlySet<Page>
}
type Closed = { readonly _tag: "closed" }
type Packet = {
  readonly _tag: "packet"
  readonly pages: ReadonlyArray<Page>
  readonly missing: ReadonlyArray<Page>
}

const assemble = (received: ReadonlyArray<Page>, emit: Emit<Packet>): Closed => {
  emit({
    _tag: "packet",
    pages: requested.filter((p) => received.includes(p)),
    missing: requested.filter((p) => !received.includes(p)),
  })
  return { _tag: "closed" }
}

const printer = (count: "deliveries" | "pages") =>
  machine<{ state: Open | Closed; event: Delivery; output: Packet }>()({
    initial: { _tag: "open", received: [], failed: new Set() },
    states: {
      open: {
        to: ["closed"],
        on: {
          page: (state, { page }, emit) => {
            if (count === "pages" && state.received.includes(page)) return undefined
            const received = [...state.received, page]
            if (received.length < requested.length) return { ...state, received }
            if (count === "deliveries") {
              // The original implementation never reports missing pages on success.
              emit({
                _tag: "packet",
                pages: requested.filter((p) => received.includes(p)),
                missing: [],
              })
              return { _tag: "closed" }
            }
            return assemble(received, emit)
          },
          failed: (state, { page }) => ({ ...state, failed: new Set(state.failed).add(page) }),
        },
        after: { ms: 20_000, to: (state, emit) => assemble(state.received, emit) },
      },
      closed: { to: [] },
    },
  })

const original = printer("deliveries")
const corrected = printer("pages")
const page = (number: Page): Delivery => ({ _tag: "page", page: number })
const timeout = { trigger: { _tag: "after" } } as const
const full = { _tag: "packet", pages: [1, 2, 3], missing: [] }
const partial = { _tag: "packet", pages: [2, 3], missing: [1] }

test("order and duplicate delivery produce a single packet of distinct pages", () => {
  expect(replay(corrected, [page(3), page(1), page(2)])).toMatchObject({ outputs: [full] })
  const duplicate = [page(1), page(1), page(2), page(3)]
  expect(replay(original, duplicate)).toMatchObject({
    outputs: [{ _tag: "packet", pages: [1, 2], missing: [] }],
    records: [{}, {}, { step: { _tag: "entered" } }, { step: { _tag: "ignored" } }],
  })
  expect(replay(corrected, duplicate)).toMatchObject({
    outputs: [full],
    records: [{}, { step: { _tag: "refused" } }, {}, { step: { _tag: "entered" } }],
  })
})

test("timeout and a deadline tie both produce an explicit missing-page report", () => {
  expect(replay(corrected, [page(2), page(3), { _tag: "failed", page: 1 }, timeout])).toMatchObject(
    {
      outputs: [partial],
      state: { _tag: "closed" },
    },
  )
  expect(replay(corrected, [page(2), page(3), timeout, page(1)])).toMatchObject({
    outputs: [partial],
    records: [{}, {}, {}, { step: { _tag: "ignored" } }],
  })
})

test("the shortest broken join can be replayed and the fixed implementation explains its first change", () => {
  const check = (m: typeof original) =>
    verify(m, {
      events: requested.flatMap((p) => [page(p), { _tag: "failed", page: p }]),
      transitions: {
        "each page accounted for": ({ step }) =>
          !("outputs" in step) ||
          step.outputs.every((p) => p.pages.length + p.missing.length === requested.length),
      },
    })
  const broken = check(original)
  expect(broken._tag).toBe("broken")
  if (broken._tag !== "broken") return
  expect(broken.trace).toHaveLength(3)
  expect(replay(original, broken)).toMatchObject({
    _tag: "replayed",
    outputs: [{ _tag: "packet", pages: [1], missing: [] }],
  })
  expect(replay(corrected, broken)).toMatchObject({
    _tag: "diverged",
    reason: "state",
    index: 1,
    expected: { received: [1, 1] },
    actual: { received: [1] },
  })
  expect(check(corrected)).toEqual({ _tag: "verified", states: 81 })
})

// original/semantics/quote.md. The first outcome owns the price. Explicit late
// deliveries exercise pure steps, even when the actor would have cancelled them.
type Order =
  | { readonly _tag: "waiting" }
  | { readonly _tag: "priced"; readonly amount: number }
  | { readonly _tag: "paid" }
type Checkout = { readonly _tag: "checkout" }
type Receipt = { readonly _tag: "receipt"; readonly amount: number }

const desk = (print: (amount: number) => number) =>
  machine<{
    state: Order
    event: Checkout
    output: Receipt
    deps: { quote: () => Promise<number> }
  }>()({
    initial: { _tag: "waiting" },
    states: {
      waiting: {
        to: ["priced"],
        invoke: (task) =>
          task({
            run: (_, { deps }) => deps.quote(),
            done: (_, amount) => ({ _tag: "priced", amount }),
            fail: () => ({ _tag: "priced", amount: 12 }),
          }),
        after: { ms: 2_000, to: () => ({ _tag: "priced", amount: 12 }) },
      },
      priced: {
        to: ["paid"],
        on: {
          checkout: ({ amount }, _, emit) => {
            emit({ _tag: "receipt", amount: print(amount) })
            return { _tag: "paid" }
          },
        },
      },
      paid: { to: [] },
    },
  })

const shop = desk((amount) => amount)
const quote = { trigger: { _tag: "done", result: 8 } } as const

test("early, timer first, quote first and late schedules print the first accepted price", () => {
  expect(replay(shop, [quote, "checkout"])).toMatchObject({ outputs: [{ amount: 8 }] })
  expect(replay(shop, [timeout, quote, "checkout"])).toMatchObject({ outputs: [{ amount: 12 }] })
  expect(replay(shop, [quote, timeout, "checkout"])).toMatchObject({ outputs: [{ amount: 8 }] })
  expect(replay(shop, [timeout, "checkout", quote])).toMatchObject({ outputs: [{ amount: 12 }] })
  expect(
    replay(shop, [{ trigger: { _tag: "fail", error: new Error() } }, "checkout"]),
  ).toMatchObject({
    outputs: [{ amount: 12 }],
  })
})

test("replay an actor log without contacting the carrier or printing again and detect output-only drift", async () => {
  const records: Array<StepRecord<Order, Checkout, Receipt>> = []
  const receipts: Array<Receipt> = []
  const running = actor(shop, {
    deps: { quote: async () => 8 },
    onStep: (record) => records.push(record),
    onOutput: (receipt) => receipts.push(receipt),
  })
  const priced = running.waitForStep(({ trigger }) => trigger._tag === "done")
  const stop = running.subscribe(() => {})
  await priced
  running.send("checkout")
  stop()

  expect(replay(shop, records)).toEqual({
    _tag: "replayed",
    state: running.get(),
    records,
    outputs: receipts,
  })
  expect(receipts).toEqual([{ _tag: "receipt", amount: 8 }])
  expect(
    replay(
      desk((amount) => amount + 1),
      records,
    ),
  ).toMatchObject({
    _tag: "diverged",
    index: 1,
    reason: "step",
    expected: { outputs: [{ amount: 8 }] },
    actual: { outputs: [{ amount: 9 }] },
  })
  expect(replay(shop, records.slice(1))).toMatchObject({ _tag: "replayed", outputs: receipts })
  expect(replay(shop, { initial: shop.initial, trace: records.slice(1) })).toMatchObject({
    _tag: "diverged",
    index: 0,
    reason: "prev",
    expected: { _tag: "priced", amount: 8 },
    actual: { _tag: "waiting" },
  })
})
