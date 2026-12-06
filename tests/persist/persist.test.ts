// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest"

import { actor } from "../../src/index.ts"
import {
  createPersister,
  type Discard,
  type StandardSchemaV1,
  type Storage,
} from "../../src/persist.ts"
import { CartEffect, CartZod, cartMachine, type Cart } from "../shop.ts"

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

const noop = () => {}

test("a new actor resumes where the last one left off, through a Zod schema", () => {
  const persist = createPersister("local", { version: 1 })
  const first = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
  first.send({ _tag: "add" })
  first.send({ _tag: "add" })

  const second = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })

  expect(second.get()).toEqual({ _tag: "cart", items: 2 })
  expect(JSON.parse(localStorage.getItem("cart")!)).toEqual({
    version: 1,
    state: { _tag: "cart", items: 2 },
  })
})

test("supports `session` storage target", () => {
  const persist = createPersister("session")
  const first = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
  first.send({ _tag: "add" })

  expect(sessionStorage.getItem("cart")).not.toBeNull()
  expect(localStorage.getItem("cart")).toBeNull()
  expect(actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).get()).toEqual({
    _tag: "cart",
    items: 1,
  })
})

test("a new actor resumes where the last one left off, through an Effect schema", () => {
  const persist = createPersister(localStorage)
  const first = actor(cartMachine, { slot: persist("cart", CartEffect), onOutput: noop })
  first.send({ _tag: "add" })
  first.send({ _tag: "pay" })

  expect(actor(cartMachine, { slot: persist("cart", CartEffect), onOutput: noop }).get()).toEqual({
    _tag: "paying",
    items: 1,
  })
})

test("version can be overridden per key without affecting other keys", () => {
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { version: 1, onDiscard })

  const firstCart = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
  firstCart.send({ _tag: "add" })
  const firstOther = actor(cartMachine, { slot: persist("other", CartZod), onOutput: noop })
  firstOther.send({ _tag: "add" })

  // Bump only `cart` to version 2; `other` stays on version 1.
  expect(
    actor(cartMachine, { slot: persist("cart", CartZod, { version: 2 }), onOutput: noop }).get(),
  ).toEqual(cartMachine.initial)
  expect(actor(cartMachine, { slot: persist("other", CartZod), onOutput: noop }).get()).toEqual({
    _tag: "cart",
    items: 1,
  })
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", { _tag: "version", found: 1 })
})

test("moving to a state the schema leaves out removes the key without calling `onDiscard`", () => {
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { onDiscard })
  const first = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
  first.send({ _tag: "add" })
  first.send({ _tag: "pay" })
  expect(localStorage.getItem("cart")).not.toBeNull()

  first.send({ _tag: "confirm" })
  expect(localStorage.getItem("cart")).toBeNull()

  const second = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })

  expect(second.get()).toEqual(cartMachine.initial)
  expect(onDiscard).not.toHaveBeenCalled()
})

test("`clear()` removes the stored key without calling `onDiscard`", () => {
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { onDiscard })
  const slot = persist("cart", CartZod)
  const first = actor(cartMachine, { slot, onOutput: noop })
  first.send({ _tag: "add" })
  expect(localStorage.getItem("cart")).not.toBeNull()

  slot.clear()

  expect(localStorage.getItem("cart")).toBeNull()
  expect(actor(cartMachine, { slot, onOutput: noop }).get()).toEqual(cartMachine.initial)
  expect(onDiscard).not.toHaveBeenCalled()
})

test("saved data the schema rejects is discarded with its issues", () => {
  localStorage.setItem("cart", JSON.stringify({ version: 0, state: { _tag: "cart", items: "2" } }))
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { onDiscard })

  expect(actor(cartMachine, { slot: persist("cart", CartEffect), onOutput: noop }).get()).toEqual(
    cartMachine.initial,
  )
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", {
    _tag: "invalid",
    issues: [expect.objectContaining({ path: ["items"] })],
  })
})

test("saved data from another version is discarded", () => {
  localStorage.setItem("cart", JSON.stringify({ version: 1, state: { _tag: "cart", items: 2 } }))
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { version: 2, onDiscard })

  expect(actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).get()).toEqual(
    cartMachine.initial,
  )
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", { _tag: "version", found: 1 })
})

test("saved data without an envelope is discarded as another version", () => {
  localStorage.setItem("cart", JSON.stringify({ _tag: "cart", items: 2 }))
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { onDiscard })

  expect(actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).get()).toEqual(
    cartMachine.initial,
  )
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", { _tag: "version", found: undefined })
})

test("corrupt JSON is discarded with the parse error", () => {
  localStorage.setItem("cart", "{")
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { onDiscard })

  expect(actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).get()).toEqual(
    cartMachine.initial,
  )
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", {
    _tag: "json",
    error: expect.any(SyntaxError),
  })
})

test("a read that throws is discarded with `load` instead of crashing actor creation", () => {
  const denied = new DOMException("Denied", "SecurityError")
  const storage: Storage = {
    getItem: () => {
      throw denied
    },
    setItem: () => {},
    removeItem: () => {},
  }
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(storage, { onDiscard })

  expect(actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).get()).toEqual(
    cartMachine.initial,
  )
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", { _tag: "load", error: denied })
})

test("a missing key starts from `initial` without discarding anything", () => {
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { onDiscard })

  expect(actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).get()).toEqual(
    cartMachine.initial,
  )
  expect(onDiscard).not.toHaveBeenCalled()
})

test("an async schema throws an error that names the key", () => {
  localStorage.setItem("cart", JSON.stringify({ version: 0, state: { _tag: "cart", items: 2 } }))
  const Async: StandardSchemaV1<unknown, Cart> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: async () => ({ value: { _tag: "cart", items: 2 } }),
    },
  }
  const persist = createPersister(localStorage)

  expect(() => actor(cartMachine, { slot: persist("cart", Async), onOutput: noop })).toThrow(
    '"cart": only synchronous schemas are supported',
  )
})

test("a write that fails is discarded and removes the old data, and the step goes on", () => {
  localStorage.setItem("cart", JSON.stringify({ version: 0, state: { _tag: "cart", items: 1 } }))
  const full = new DOMException("Quota exceeded", "QuotaExceededError")
  const storage: Storage = {
    getItem: (key) => localStorage.getItem(key),
    setItem: () => {
      throw full
    },
    removeItem: (key) => localStorage.removeItem(key),
  }
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const running = actor(cartMachine, {
    slot: createPersister(storage, { onDiscard })("cart", CartZod),
    onOutput: noop,
  })
  const seen: Array<Cart> = []
  running.subscribe((state) => seen.push(state))

  running.send({ _tag: "pay" })

  expect(seen).toEqual([
    { _tag: "cart", items: 1 },
    { _tag: "paying", items: 1 },
  ])
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", { _tag: "save", error: full })
  expect(localStorage.getItem("cart")).toBeNull()
})

test("a throwing `removeItem` inside failed `save` or `clear` never crashes `send`", () => {
  const denied = new DOMException("Denied", "SecurityError")
  const storage: Storage = {
    getItem: () => null,
    setItem: () => {
      throw denied
    },
    removeItem: () => {
      throw denied
    },
  }
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const slot = createPersister(storage, { onDiscard })("cart", CartZod)
  const running = actor(cartMachine, { slot, onOutput: noop })

  expect(() => running.send({ _tag: "add" })).not.toThrow()
  expect(() => slot.clear()).not.toThrow()
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", { _tag: "save", error: denied })
})

test("without storage, a slot loads nothing and saves nothing", () => {
  const persist = createPersister(undefined)
  const running = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })

  running.send({ _tag: "add" })

  expect(running.get()).toEqual({ _tag: "cart", items: 1 })
  expect(actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).get()).toEqual(
    cartMachine.initial,
  )
  expect(localStorage.length).toBe(0)
})
