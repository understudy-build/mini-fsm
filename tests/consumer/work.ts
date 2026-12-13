import { expectTypeOf } from "vitest"

import * as f from "../../src/index.ts"

type Payment = {
  state:
    | { _tag: "paying"; invoice: string }
    | { _tag: "paid"; receipt: string }
    | { _tag: "failed" }
    | { _tag: "idle" }
  event: { _tag: "cancel" }
  deps: { pay: (invoice: string, opts: { signal: AbortSignal }) => Promise<{ id: string }> }
}

const payment = f.machine<Payment>()
const initial = { _tag: "paying", invoice: "i" } as const
const result = payment({
  initial,
  states: {
    paying: {
      to: ["paid", "failed"],
      use: [
        f.invoke({
          run: ({ invoice }, { deps, signal }) => deps.pay(invoice, { signal }),
          done: (_, value) => ({ _tag: "paid", receipt: value.id }),
          fail: "failed",
        }),
        f.after(10_000, "failed"),
      ],
    },
    paid: {},
    failed: {},
    idle: { use: f.effect(() => {}) },
  },
})
expectTypeOf<f.InvokesOf<typeof result>>().toEqualTypeOf<{ readonly paying: { id: string } }>()
// @ts-expect-error The timer never widens the expected result.
result.done(initial, 0)
const reversed = payment({
  initial,
  states: {
    paying: {
      to: "failed",
      use: [
        f.after(100, "failed"),
        f.invoke({ run: () => Promise.resolve(1), done: "failed", fail: "failed" }),
      ],
    },
    paid: {},
    failed: {},
    idle: {},
  },
})
expectTypeOf<f.InvokesOf<typeof reversed>>().toEqualTypeOf<{ readonly paying: number }>()

payment({
  initial,
  states: {
    paying: {
      to: "failed",
      // @ts-expect-error The success handler cannot escape the declared exits.
      use: f.invoke({
        run: () => Promise.resolve(),
        done: () => ({ _tag: "paid", receipt: "x" }),
        fail: "failed",
      }),
    },
    paid: {},
    failed: {},
    idle: {},
  },
})
payment({
  initial,
  states: {
    paying: {
      to: ["paid", "failed"],
      // @ts-expect-error A bare target cannot omit the receipt.
      use: f.after(5, "paid"),
    },
    paid: {},
    failed: {},
    idle: {},
  },
})
