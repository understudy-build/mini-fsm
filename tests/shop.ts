import { Schema } from "effect"
import { z } from "zod"

import { withWork, effect } from "../src/work.ts"

const machine = withWork({ effect })

export type Cart =
  | { readonly _tag: "cart"; readonly items: number }
  | { readonly _tag: "paying"; readonly items: number }
  | { readonly _tag: "paid" }
export type CartEvent =
  | { readonly _tag: "add" }
  | { readonly _tag: "pay" }
  | { readonly _tag: "confirm" }
export type CartOutput =
  | { readonly _tag: "toast"; readonly message: string }
  | { readonly _tag: "track"; readonly event: string }

// Static pure machine: one-shot effects are typed outputs, and `paying.effect` can be wired or static.
export const shop = (charge: () => void = () => {}) =>
  machine<{ state: Cart; event: CartEvent; output: CartOutput }>()({
    initial: { _tag: "cart", items: 0 },
    states: {
      cart: {
        to: "paying",
        on: {
          add: (state, _, emit) => {
            emit({ _tag: "toast", message: "Added" })
            return { ...state, items: state.items + 1 }
          },
          pay: (state, _, emit) => {
            if (state.items === 0) {
              emit({ _tag: "toast", message: "Your cart is empty" })
              return
            }
            emit({ _tag: "toast", message: "Paying" })
            emit({ _tag: "track", event: "pay" })
            return { _tag: "paying", items: state.items }
          },
        },
      },
      paying: {
        to: "paid",
        on: { confirm: "paid" },
        effect: () => charge(),
      },
      paid: {},
    },
  })

export const cartMachine = shop()

export const formatOutput = (output: CartOutput): string => {
  switch (output._tag) {
    case "toast":
      return `toast: ${output.message}`
    case "track":
      return `track: ${output.event}`
    default: {
      const unreachable: never = output
      throw new Error(`Unhandled output: ${JSON.stringify(unreachable)}`)
    }
  }
}

// What a reload may resume: `paid` is left out, so a finished order starts a new cart.
export const CartZod = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("cart"), items: z.number() }),
  z.object({ _tag: z.literal("paying"), items: z.number() }),
])

export const CartEffect = Schema.toStandardSchemaV1(
  Schema.Union([
    Schema.TaggedStruct("cart", { items: Schema.Number }),
    Schema.TaggedStruct("paying", { items: Schema.Number }),
  ]),
)
