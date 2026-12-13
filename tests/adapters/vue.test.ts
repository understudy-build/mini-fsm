// @vitest-environment happy-dom
import { fireEvent, screen } from "@testing-library/dom"
import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { createSSRApp, defineComponent, effectScope, h } from "vue"
import { renderToString } from "vue/server-renderer"

import { useActor, useMachine } from "../../src/adapters/vue.ts"
import { createPersister, type Persist } from "../../src/persist.ts"
import { actor, withWork, after, invoke } from "../../src/work.ts"
import { searchMachine } from "../search.ts"
import { CartZod, cartMachine } from "../shop.ts"
import { fakeFetch } from "../utils.ts"

const machine = withWork({ after, invoke })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
  document.body.innerHTML = ""
})

const Search = defineComponent(() => {
  const { state, send } = useMachine(searchMachine)
  return () =>
    h("div", [
      h(
        "button",
        { type: "button", onClick: () => send({ _tag: "search", query: "ts" }) },
        "Search",
      ),
      state.value._tag === "success"
        ? h(
            "ul",
            state.value.items.map((item) => h("li", item)),
          )
        : null,
    ])
})

test("shows results after a search", async () => {
  const requests = fakeFetch()
  const wrapper = mount(Search)

  await wrapper.get("button").trigger("click")
  requests[0]!.respond(["typescript"])
  await flushPromises()

  expect(wrapper.get("li").text()).toBe("typescript")
})

test("unmount aborts the request in flight", async () => {
  const requests = fakeFetch()
  const wrapper = mount(Search)

  await wrapper.get("button").trigger("click")
  wrapper.unmount()

  expect(requests[0]!.signal.aborted).toBe(true)
})

test("works inside an `effectScope` outside a component and aborts on scope stop", async () => {
  const requests = fakeFetch()
  const warned = vi.spyOn(console, "warn")
  const scope = effectScope()
  const result = scope.run(() => useMachine(searchMachine))!

  const { state, send } = result
  send({ _tag: "search", query: "ts" })
  expect(state.value).toEqual({ _tag: "loading", query: "ts" })
  expect(requests).toHaveLength(1)

  scope.stop()
  expect(requests[0]!.signal.aborted).toBe(true)
  expect(warned).not.toHaveBeenCalled()
})

test("`useActor` binds an existing shared actor", async () => {
  const shared = actor(cartMachine, { onOutput: () => {} })
  const View = defineComponent(() => {
    const { state, send, can } = useActor(shared)
    return () =>
      h("div", [
        h("button", { type: "button", onClick: () => send({ _tag: "add" }) }, "Add"),
        h("button", { type: "button", disabled: !can({ _tag: "pay" }) }, "Pay"),
        h("p", state.value._tag === "paid" ? "Paid" : String(state.value.items)),
      ])
  })

  const wrapper = mount(View)
  expect(wrapper.get("p").text()).toBe("0")

  await wrapper.get("button").trigger("click")
  expect(wrapper.get("p").text()).toBe("1")
  expect(shared.get()).toEqual({ _tag: "cart", items: 1 })
  wrapper.unmount()
})

const Shop = defineComponent(() => {
  const { send, can } = useMachine(cartMachine, { onOutput: () => {} })
  return () =>
    h("div", [
      h("button", { type: "button", onClick: () => send({ _tag: "add" }) }, "Add"),
      h(
        "button",
        { type: "button", disabled: !can({ _tag: "pay" }), onClick: () => send({ _tag: "pay" }) },
        "Pay",
      ),
    ])
})

test("a control follows what the machine can take", async () => {
  mount(Shop, { attachTo: document.body })
  const pay = screen.getByRole("button", { name: "Pay" })
  expect(pay).toHaveProperty("disabled", true)

  fireEvent.click(screen.getByRole("button", { name: "Add" }))
  await flushPromises()

  expect(pay).toHaveProperty("disabled", false)
})

const Cart = (persist: Persist) =>
  defineComponent(() => {
    const { state } = useMachine(cartMachine, {
      slot: persist("cart", CartZod),
      onOutput: () => {},
    })
    return () =>
      h(
        "p",
        state.value._tag === "paid" ? "Paid" : `${state.value._tag}: ${state.value.items} items`,
      )
  })

test("the server skips slot loading, renders initial, and hydration then shows the saved state", async () => {
  localStorage.setItem("cart", JSON.stringify({ version: 0, state: { _tag: "cart", items: 2 } }))
  const loadSpy = vi.fn<(key: string) => string | null>(() => localStorage.getItem("cart"))
  const ssrStorage = {
    getItem: loadSpy,
    setItem: (k: string, v: string) => localStorage.setItem(k, v),
    removeItem: (k: string) => localStorage.removeItem(k),
  }
  const container = document.createElement("div")
  container.innerHTML = await renderToString(createSSRApp(Cart(createPersister(ssrStorage))))
  document.body.append(container)
  expect(container.textContent).toBe("cart: 0 items")
  expect(loadSpy).not.toHaveBeenCalled()
  const logged = vi.spyOn(console, "error")
  const warned = vi.spyOn(console, "warn")

  const app = createSSRApp(Cart(createPersister(localStorage)))
  app.mount(container)
  await flushPromises()

  expect(screen.getByText("cart: 2 items")).toBeTruthy()
  expect(logged).not.toHaveBeenCalled()
  expect(warned).not.toHaveBeenCalled()
  app.unmount()
})

test("a client-only mount renders the saved state from the first render", () => {
  localStorage.setItem("cart", JSON.stringify({ version: 0, state: { _tag: "cart", items: 2 } }))

  // No flush: the first render already has it.
  const wrapper = mount(Cart(createPersister(localStorage)))

  expect(wrapper.text()).toBe("cart: 2 items")
})

test("`useMachine` supports `deps` getter, `invoke`, `after`, and exhaustive `onOutput` map in Vue", async () => {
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

  const View = defineComponent(() => {
    const { state, send } = useMachine(m, {
      deps: () => ({ load: () => deferred.promise }),
      onOutput: { loaded: ({ text }) => outputs.push(text) },
    })
    return () => h("button", { type: "button", onClick: () => send("go") }, state.value._tag)
  })

  const wrapper = mount(View)
  await wrapper.get("button").trigger("click")
  expect(wrapper.text()).toBe("loading")

  deferred.resolve("ok")
  await flushPromises()
  expect(wrapper.text()).toBe("done")
  expect(outputs).toEqual(["ok"])

  vi.advanceTimersByTime(500)
  await flushPromises()
  expect(wrapper.text()).toBe("idle")
  wrapper.unmount()
  vi.useRealTimers()
})

test("`useMachine` exposes `actor` for `waitFor` and `stop`, and `useActor` supports `select`", async () => {
  const scope = effectScope()
  const {
    state,
    send,
    actor: running,
  } = scope.run(() => useMachine(cartMachine, { onOutput: () => {} }))!

  const settled = running.waitFor("paying")
  send("add")
  send("pay")
  const payingState = await settled
  expect(payingState).toEqual({ _tag: "paying", items: 1 })
  expect(state.value).toEqual({ _tag: "paying", items: 1 })
  expect(running.get()).toEqual({ _tag: "paying", items: 1 })
  scope.stop()

  // `useActor` with `select` skips unrelated component re-renders.
  const shared = actor(cartMachine, { onOutput: () => {} })
  let renders = 0
  const Badge = defineComponent(() => {
    const { state: tag } = useActor(shared, (s) => s._tag)
    return () => {
      renders += 1
      return h("p", tag.value)
    }
  })

  const wrapper = mount(Badge)
  expect(renders).toBe(1)
  expect(wrapper.text()).toBe("cart")

  shared.send("add")
  await flushPromises()
  expect(renders).toBe(1)

  shared.send("pay")
  await flushPromises()
  expect(renders).toBe(2)
  expect(wrapper.text()).toBe("paying")
  wrapper.unmount()
})
