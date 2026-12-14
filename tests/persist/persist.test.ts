// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest"

import { actor } from "../../src/index.ts"
import {
  clear,
  createPersister,
  skip,
  IncompatibleSnapshot,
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
  expect(() =>
    actor(cartMachine, { slot: persist("cart", { schema: CartZod, version: 2 }), onOutput: noop }),
  ).toThrow(IncompatibleSnapshot)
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

test("an unknown version blocks startup until explicitly cleared", () => {
  localStorage.setItem("cart", JSON.stringify({ version: 1, state: { _tag: "cart", items: 2 } }))
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { version: 2, onDiscard })

  const slot = persist("cart", CartZod)
  expect(() => actor(cartMachine, { slot, onOutput: noop })).toThrow(
    '"cart": cannot restore version 1 as version 2',
  )
  expect(onDiscard).toHaveBeenCalledExactlyOnceWith("cart", { _tag: "version", found: 1 })
  slot.save(cartMachine.initial)
  expect(JSON.parse(localStorage.getItem("cart")!)).toEqual({
    version: 1,
    state: { _tag: "cart", items: 2 },
  })
  slot.clear()
  const fresh = actor(cartMachine, { slot, onOutput: noop })
  fresh.send("add")
  expect(slot.load()).toEqual({ _tag: "cart", items: 1 })
})

test("saved data without an envelope blocks startup", () => {
  localStorage.setItem("cart", JSON.stringify({ _tag: "cart", items: 2 }))
  const onDiscard = vi.fn<(key: string, reason: Discard) => void>()
  const persist = createPersister(localStorage, { onDiscard })

  expect(() => actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })).toThrow(
    IncompatibleSnapshot,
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

test("a stale writer cannot resurrect a checkpoint another tab has removed", () => {
  const changes: Discard[] = []
  const persist = createPersister(localStorage, { onDiscard: (_, reason) => changes.push(reason) })
  const live = persist("cart", CartZod)
  const first = actor(cartMachine, { slot: live, onOutput: noop })
  first.send("add")
  const other = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
  live.clear()
  other.send("add")
  expect(other.get()).toEqual({ _tag: "cart", items: 2 })
  expect(localStorage.getItem("cart")).toBeNull()
  expect(changes).toEqual([{ _tag: "conflict" }])
})

test("only fields the schema decodes cross the storage boundary", () => {
  const slot = createPersister(localStorage)("cart", CartZod)
  const state = { _tag: "cart", items: 2, transient: "private" } as const
  slot.save(state)
  expect(JSON.parse(localStorage.getItem("cart")!)).toEqual({
    version: 0,
    state: { _tag: "cart", items: 2 },
  })
})

test("version numbers must be safe and migrations must start on an older version", () => {
  const persist = createPersister(localStorage)
  expect(() => persist("cart", { schema: CartZod, version: Infinity })).toThrow(RangeError)
  expect(() => persist("cart", { schema: CartZod, version: 1, migrate: { 2: CartZod } })).toThrow(
    RangeError,
  )
})

test("the next commit can repair a corrupt record that has not changed since loading", () => {
  localStorage.setItem("cart", "{")
  const failures: Discard[] = []
  const persist = createPersister(localStorage, { onDiscard: (_, reason) => failures.push(reason) })
  actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).send("add")
  expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 1 })
  expect(failures).toEqual([{ _tag: "json", error: expect.any(SyntaxError) }])
})

test("a failed final-state removal reports the risk of restoring stale work", () => {
  const error = new Error("storage is read only")
  const storage: Storage = {
    getItem: () => JSON.stringify({ version: 0, state: { _tag: "paying", items: 1 } }),
    setItem: () => {},
    removeItem: () => {
      throw error
    },
  }
  const failures: Discard[] = []
  const slot = createPersister(storage, { onDiscard: (_, reason) => failures.push(reason) })(
    "cart",
    CartZod,
  )
  const running = actor(cartMachine, { slot, onOutput: noop })
  running.send("confirm")
  expect(running.get()).toEqual({ _tag: "paid" })
  expect(failures).toEqual([{ _tag: "save", error }])
})

test("a string version cannot select a numeric migration", () => {
  localStorage.setItem("cart", JSON.stringify({ version: "1", state: { _tag: "cart", items: 1 } }))
  const slot = createPersister(localStorage)("cart", {
    version: 2,
    schema: CartZod,
    migrate: { 1: CartZod },
  })
  expect(() => actor(cartMachine, { slot, onOutput: noop })).toThrow(IncompatibleSnapshot)
})

test("A transient payment preserves its cart and confirmation clears it", () => {
  const reasons: Discard[] = []
  const persist = createPersister(localStorage, {
    version: 3,
    onDiscard: (_, reason) => reasons.push(reason),
  })
  const slot = persist("cart", {
    schema: CartZod,
    encode: (s: Cart) => (s._tag === "paying" ? skip : s._tag === "paid" ? clear : s),
  })
  const running = actor(cartMachine, { slot, onOutput: noop })
  running.send("add")
  running.send("pay")
  expect(running.get()._tag).toBe("paying")
  expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 1 })
  running.send("confirm")
  expect(localStorage.getItem("cart")).toBeNull()
  expect(reasons).toEqual([])
})

test("An invalid projection reports its issues without clearing the last valid checkpoint", () => {
  const reasons: Discard[] = []
  const persist = createPersister(localStorage, { onDiscard: (_, reason) => reasons.push(reason) })
  const slot = persist("cart", {
    schema: CartZod,
    encode: (s: Cart) =>
      s._tag === "paid" ? clear : { _tag: "cart", items: s.items === 2 ? NaN : s.items },
  })
  const running = actor(cartMachine, { slot, onOutput: noop })
  running.send("add")
  running.send("add")
  expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 1 })
  expect(reasons).toEqual([{ _tag: "invalid", issues: expect.any(Array) }])
})

test.each(["encode", "validate"])(
  "A throw in %s preserves the last checkpoint and reports one failed save",
  (stage) => {
    const error = new Error(stage)
    const reasons: Discard[] = []
    const persist = createPersister(localStorage, {
      onDiscard: (_, reason) => reasons.push(reason),
    })
    let failing = false
    const schema: StandardSchemaV1<unknown, Exclude<Cart, { _tag: "paid" }>> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => {
          if (failing && stage === "validate") throw error
          return CartZod["~standard"].validate(value)
        },
      },
    }
    const slot = persist("cart", {
      schema,
      encode: (s: Cart) => {
        if (failing && stage === "encode") throw error
        return s._tag === "paid" ? clear : s
      },
    })
    const running = actor(cartMachine, { slot, onOutput: noop })
    running.send("add")
    failing = true
    running.send("add")
    expect(running.get()).toEqual({ _tag: "cart", items: 2 })
    expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 1 })
    failing = false
    running.send("add")
    expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 3 })
    expect(reasons).toEqual([{ _tag: "save", error }])
  },
)

test("Clearing unavailable storage leaves the next write able to compare saved bytes", () => {
  const reasons: Discard[] = []
  const persist = createPersister("local", { onDiscard: (_, reason) => reasons.push(reason) })
  const slot = persist("cart", CartZod)
  const running = actor(cartMachine, { slot, onOutput: noop })
  running.send("add")
  vi.stubGlobal("window", undefined)
  try {
    slot.clear()
  } finally {
    vi.unstubAllGlobals()
  }
  running.send("add")
  expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 2 })
  expect(reasons).toEqual([])
})

test("An encoded clear cannot remove a newer writer's checkpoint", () => {
  const reasons: Discard[] = []
  const persist = createPersister(localStorage, { onDiscard: (_, reason) => reasons.push(reason) })
  const slot = persist("cart", { schema: CartZod, encode: () => clear })
  slot.load()
  const other: Cart = { _tag: "cart", items: 2 }
  persist("cart", CartZod).save(other)
  slot.save({ _tag: "paid" })
  expect(reasons).toEqual([{ _tag: "conflict" }])
  expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 2 })
})

const storageWith = (overrides: Partial<Storage>): Storage => ({
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: (key) => localStorage.removeItem(key),
  ...overrides,
})

test("A failed explicit clear leaves the writer able to update its own checkpoint", () => {
  const storage = storageWith({
    removeItem: () => {
      throw new Error("read only")
    },
  })
  const reasons: Discard[] = []
  const persist = createPersister(storage, { onDiscard: (_, reason) => reasons.push(reason) })
  const slot = persist("cart", CartZod)
  const running = actor(cartMachine, { slot, onOutput: noop })
  running.send("add")
  slot.clear()
  running.send("add")
  expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 2 })
  expect(reasons).toEqual([])
})

test("A comparison read failure during save reports one save error and permits retry", () => {
  const error = new Error("temporarily denied")
  let denied = false
  const storage = storageWith({
    getItem: (key) => {
      if (denied) throw error
      return localStorage.getItem(key)
    },
  })
  const reasons: Discard[] = []
  const persist = createPersister(storage, { onDiscard: (_, reason) => reasons.push(reason) })
  const running = actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop })
  running.send("add")
  denied = true
  running.send("add")
  denied = false
  expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 1 })
  running.send("add")
  expect(persist("cart", CartZod).load()).toEqual({ _tag: "cart", items: 3 })
  expect(reasons).toEqual([{ _tag: "save", error }])
})

test("A rollback read failure cannot report a second discard", () => {
  const error = new Error("quota")
  let denied = false
  const storage = storageWith({
    getItem: (key) => {
      if (denied) throw new Error("read failed")
      return localStorage.getItem(key)
    },
    setItem: () => {
      denied = true
      throw error
    },
  })
  const reasons: Discard[] = []
  const persist = createPersister(storage, { onDiscard: (_, reason) => reasons.push(reason) })
  actor(cartMachine, { slot: persist("cart", CartZod), onOutput: noop }).send("add")
  expect(reasons).toEqual([{ _tag: "save", error }])
})

test("Failed JSON serialization preserves another writer's checkpoint and reports only save", () => {
  const schema: StandardSchemaV1<unknown, { _tag: "amount"; amount: bigint }> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: () => ({ value: { _tag: "amount", amount: 1n } }),
    },
  }
  const reasons: Discard[] = []
  const slot = createPersister(localStorage, { onDiscard: (_, reason) => reasons.push(reason) })(
    "cart",
    schema,
  )
  slot.load()
  localStorage.setItem("cart", "newer")
  slot.save({ _tag: "amount" })
  expect(reasons).toEqual([{ _tag: "save", error: expect.any(TypeError) }])
  expect(localStorage.getItem("cart")).toBe("newer")
})

test("Rejecting async schemas are configuration errors on load, migration and save", () => {
  const asyncSchema: StandardSchemaV1<unknown, Exclude<Cart, { _tag: "paid" }>> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: () => {
        // A thenable may only expose then, without a catch method.
        const rejected = Promise.reject(new Error("rejected"))
        return Object.defineProperty(rejected, "catch", { value: undefined })
      },
    },
  }
  const reasons: Discard[] = []
  const persist = createPersister(localStorage, { onDiscard: (_, reason) => reasons.push(reason) })
  const saved = JSON.stringify({ version: 0, state: { _tag: "cart", items: 1 } })
  localStorage.setItem("cart", saved)
  const current = persist("cart", asyncSchema)
  const migrating = persist("cart", { schema: CartZod, version: 1, migrate: { 0: asyncSchema } })
  const checking = persist("cart", { schema: asyncSchema, version: 1, migrate: { 0: CartZod } })
  for (const slot of [current, migrating, checking])
    expect(slot.load).toThrow(/only synchronous schemas/)
  expect(() => current.save({ _tag: "cart" })).toThrow(/only synchronous schemas/)
  expect(reasons).toEqual([])
  expect(localStorage.getItem("cart")).toBe(saved)
})
