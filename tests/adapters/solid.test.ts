// @vitest-environment happy-dom
import { fireEvent, screen } from "@testing-library/dom"
import * as solid from "solid-js"
import { createRenderEffect, createRoot, flush } from "solid-js"
import { afterEach, expect, test, vi } from "vitest"

import { createActor, createMachine } from "../../src/adapters/solid.ts"
import { createPersister } from "../../src/persist.ts"
import { actor, withWork, after, invoke } from "../../src/work.ts"
import { searchMachine } from "../search.ts"
import { CartZod, cartMachine } from "../shop.ts"
import { fakeFetch } from "../utils.ts"

const machine = withWork({ after, invoke })

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
  document.body.innerHTML = ""
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test("tracks state and aborts the request in flight on dispose", async () => {
  const requests = fakeFetch()
  const root = createRoot((dispose) => {
    const { state, send } = createMachine(searchMachine)
    return { state, send, dispose }
  })
  flush()
  const { state, send } = root

  send({ _tag: "search", query: "ts" })
  flush()
  expect(state()).toEqual({ _tag: "loading", query: "ts" })

  send({ _tag: "search", query: "tsx" })
  requests[1]!.respond(["tsx"])
  await settle()
  flush()
  expect(state()).toEqual({ _tag: "success", query: "tsx", items: ["tsx"] })

  send({ _tag: "search", query: "again" })
  root.dispose()
  expect(requests[2]!.signal.aborted).toBe(true)
})

test("`createActor` binds an existing shared actor", () => {
  const shared = actor(cartMachine, { onOutput: () => {} })
  const root = createRoot((dispose) => {
    const { state, send, can } = createActor(shared)
    return { state, send, can, dispose }
  })
  flush()

  expect(root.can({ _tag: "pay" })).toBe(false)
  root.send({ _tag: "add" })
  flush()

  expect(root.state()).toEqual({ _tag: "cart", items: 1 })
  expect(root.can({ _tag: "pay" })).toBe(true)
  root.dispose()
})

// No JSX compiler in the tests: the effect renders the control by hand.
const button = (name: string, onclick: () => void) => {
  const element = document.createElement("button")
  element.type = "button"
  element.textContent = name
  element.addEventListener("click", onclick)
  document.body.append(element)
  return element
}

test("a control follows what the machine can take", () => {
  const root = createRoot((dispose) => {
    const { send, can } = createMachine(cartMachine, { onOutput: () => {} })
    button("Add", () => send({ _tag: "add" }))
    const pay = button("Pay", () => send({ _tag: "pay" }))
    createRenderEffect(
      () => can({ _tag: "pay" }),
      (enabled) => {
        pay.disabled = !enabled
      },
    )
    return { dispose }
  })
  flush()
  const pay = screen.getByRole("button", { name: "Pay" })
  expect(pay).toHaveProperty("disabled", true)

  fireEvent.click(screen.getByRole("button", { name: "Add" }))
  flush()

  expect(pay).toHaveProperty("disabled", false)
  root.dispose()
})

// Hydrating for real needs `@solidjs/web` and an SSR JSX build. `hydrate()` sets this flag while it
// claims the server's DOM, and `isHydrating()` reads it.
const { sharedConfig } = solid as unknown as { sharedConfig: { hydrating: boolean } }

test("while hydrating, `state` is the state the server rendered, and moves to the saved one once settled", () => {
  localStorage.setItem("cart", JSON.stringify({ version: 0, state: { _tag: "cart", items: 2 } }))
  const persist = createPersister(localStorage)
  sharedConfig.hydrating = true
  const root = createRoot((dispose) => {
    const { state } = createMachine(cartMachine, {
      slot: persist("cart", CartZod),
      onOutput: () => {},
    })
    return { state, dispose }
  })
  sharedConfig.hydrating = false

  expect(root.state()).toEqual({ _tag: "cart", items: 0 })
  flush()
  expect(root.state()).toEqual({ _tag: "cart", items: 2 })
  root.dispose()
})

test("a client-only render has the saved state from the start", () => {
  localStorage.setItem("cart", JSON.stringify({ version: 0, state: { _tag: "cart", items: 2 } }))
  const persist = createPersister(localStorage)

  const root = createRoot((dispose) => {
    const { state } = createMachine(cartMachine, {
      slot: persist("cart", CartZod),
      onOutput: () => {},
    })
    return { state, dispose }
  })

  expect(root.state()).toEqual({ _tag: "cart", items: 2 })
  root.dispose()
})

test("`createMachine` supports `deps` getter, `invoke`, `after`, and exhaustive `onOutput` map in Solid", async () => {
  vi.useFakeTimers()
  const deferred = Promise.withResolvers<string>()
  const outputs: Array<string> = []
  const m = machine<{
    state:
      | { readonly _tag: "idle" }
      | { readonly _tag: "loading" }
      | { readonly _tag: "done"; readonly text: string }
    event: { readonly _tag: "go" }
    output: { readonly _tag: "loaded"; readonly text: string }
    deps: { readonly load: () => Promise<string> }
  }>()({
    initial: "idle",
    states: {
      idle: { to: "loading", on: { go: "loading" } },
      loading: {
        to: "done",
        invoke: (task) =>
          task({
            run: (_, { deps }) => deps.load(),
            done: (_, text, emit) => {
              emit({ _tag: "loaded", text })
              return { _tag: "done", text }
            },
            fail: () => ({ _tag: "done", text: "err" }),
          }),
      },
      done: { to: "idle", after: { ms: 500, to: "idle" } },
    },
  })

  const root = createRoot((dispose) => {
    const { state, send } = createMachine(m, {
      deps: () => ({ load: () => deferred.promise }),
      onOutput: { loaded: ({ text }) => outputs.push(text) },
    })
    return { state, send, dispose }
  })
  flush()

  root.send("go")
  flush()
  expect(root.state()).toEqual({ _tag: "loading" })

  deferred.resolve("ok")
  await Promise.resolve()
  flush()
  expect(root.state()).toEqual({ _tag: "done", text: "ok" })
  expect(outputs).toEqual(["ok"])

  vi.advanceTimersByTime(500)
  flush()
  expect(root.state()).toEqual({ _tag: "idle" })
  root.dispose()
  vi.useRealTimers()
})

test("`createMachine` exposes `actor` for `waitFor` and `stop`, and `createActor` supports `select`", async () => {
  const root = createRoot((dispose) => {
    const { state, send, actor: running } = createMachine(cartMachine, { onOutput: () => {} })
    return { state, send, running, dispose }
  })
  flush()

  const settled = root.running.waitFor("paying")
  root.send("add")
  root.send("pay")
  flush()

  const payingState = await settled
  expect(payingState).toEqual({ _tag: "paying", items: 1 })
  expect(root.state()).toEqual({ _tag: "paying", items: 1 })
  expect(root.running.get()).toEqual({ _tag: "paying", items: 1 })
  root.dispose()

  // `createActor` with `select` skips unrelated downstream computations.
  const shared = actor(cartMachine, { onOutput: () => {} })
  const seen: Array<string> = []
  const selRoot = createRoot((dispose) => {
    const { state: tag } = createActor(shared, (s) => s._tag)
    createRenderEffect(
      () => tag(),
      (value) => {
        seen.push(value)
      },
    )
    return { tag, dispose }
  })
  flush()
  expect(seen).toEqual(["cart"])

  shared.send("add")
  flush()
  expect(seen).toEqual(["cart"])

  shared.send("pay")
  flush()
  expect(seen).toEqual(["cart", "paying"])
  selRoot.dispose()
})
