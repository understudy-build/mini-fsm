// Compile-time checks, run by `pnpm typecheck`: each `@ts-expect-error` fails the typecheck if the
// line below it compiles.
import { expectTypeOf } from "vitest"
import { z } from "zod"

import { useActor as useReactActor, useMachine as useReact } from "../../src/adapters/react.ts"
import {
  createActor as createSolidActor,
  createMachine as createSolid,
} from "../../src/adapters/solid.ts"
import {
  createActor as createSvelteActor,
  createMachine as createSvelte,
} from "../../src/adapters/svelte.ts"
import { useActor as useVueActor, useMachine as useVue } from "../../src/adapters/vue.ts"
import { actor, type Slot, type Tagged } from "../../src/index.ts"
import { createPersister } from "../../src/persist.ts"
import { CartEffect, CartZod, cartMachine, type Cart } from "../shop.ts"

const persist = createPersister(undefined)
const noop = () => {}
type Resumable = Exclude<Cart, { _tag: "paid" }>

// The slot loads what the schema decodes, saves any tagged state, and exposes `clear`.
expectTypeOf(persist("cart", CartEffect).load).returns.toEqualTypeOf<Resumable | undefined>()
expectTypeOf(persist("cart", CartZod).save).parameter(0).toEqualTypeOf<Tagged>()
expectTypeOf(persist("cart", CartZod).clear).toEqualTypeOf<() => void>()

// Schemas that leave out `paid` fit the machine without a cast.
actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
actor(cartMachine, { slot: persist("cart", CartEffect), onOutput: noop })
useReact(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
useVue(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
createSolid(cartMachine, { slot: persist("cart", CartEffect), onOutput: noop })
createSvelte(cartMachine, { slot: persist("cart", CartEffect), onOutput: noop })

// `initial` and `slot` can be combined, and `useActor` / `createActor` preserve `State`.
const shared = actor(cartMachine, {
  initial: { _tag: "cart", items: 3 },
  slot: persist("cart", { schema: CartZod, version: 2 }),
  onOutput: noop,
})
expectTypeOf(useReactActor(shared).state).toEqualTypeOf<Cart>()
expectTypeOf(useVueActor(shared).state.value).toEqualTypeOf<Cart>()
expectTypeOf(createSolidActor(shared).state()).toEqualTypeOf<Cart>()
expectTypeOf(createSvelteActor(shared).state).toEqualTypeOf<Cart>()

// `initial` still takes a state (or bare tag), and adapters still infer `State` from the machine.
expectTypeOf(useReact(cartMachine, { initial: "paid", onOutput: noop }).state).toEqualTypeOf<Cart>()

// @ts-expect-error the schema decodes a state the machine does not have
actor(cartMachine, { slot: persist("cart", z.object({ _tag: z.literal("lost") })), onOutput: noop })

const partial: Slot<Resumable> = { load: () => undefined, save: () => {} }
// @ts-expect-error a hand-built slot whose `save` only takes some states would miss `paid`
actor(cartMachine, { slot: partial, onOutput: noop })

// @ts-expect-error the schema must decode a tagged state
persist("cart", z.number())

const Basket = z.object({ count: z.number() })
const upgraded = persist("cart", {
  version: 2,
  schema: CartEffect,
  migrate: {
    0: Basket.transform(({ count }) => ({ _tag: "cart" as const, items: count })),
    1: CartZod,
  },
})
expectTypeOf(upgraded.load).returns.toEqualTypeOf<Resumable | undefined>()
persist("cart", {
  version: 2,
  schema: CartZod,
  migrate: {
    // @ts-expect-error a migration must decode into the current schema's output type
    1: z.object({ _tag: z.literal("paid") }),
  },
})

const projected = persist("cart", {
  schema: CartZod,
  encode: (s: Cart) => ({ _tag: "cart", items: s._tag === "paid" ? 0 : s.items }),
})
expectTypeOf(projected.save).parameter(0).toEqualTypeOf<Cart>()
expectTypeOf(projected.load).returns.toEqualTypeOf<z.output<typeof CartZod> | undefined>()
actor(cartMachine, { slot: projected, onOutput: noop })
persist("cart", {
  schema: CartZod,
  // @ts-expect-error projected values must match the checkpoint schema
  encode: () => ({ _tag: "lost" }),
})

persist("cart", {
  schema: CartZod,
  // @ts-expect-error a wider input union cannot add paid to the schema's output
  encode: (s: Cart) => s,
})
