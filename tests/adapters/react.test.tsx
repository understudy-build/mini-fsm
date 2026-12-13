// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { StrictMode, useLayoutEffect, useState } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, expect, test, vi } from "vitest"

import { useActor, useMachine } from "../../src/adapters/react.ts"
import { createPersister, type Persist } from "../../src/persist.ts"
import { actor, withWork, effect, invoke, work, type Actor } from "../../src/work.ts"
import { searchMachine, type State } from "../search.ts"
import { CartZod, cartMachine, type Cart, type CartEvent, type CartOutput } from "../shop.ts"
import { fakeFetch } from "../utils.ts"

const machine = withWork({ effect, invoke, work })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
  document.body.innerHTML = ""
})

const Search = ({ initial }: { initial?: State }) => {
  const { state, send } = useMachine(searchMachine, initial ? { initial } : undefined)
  return (
    <div>
      <button type="button" onClick={() => send({ _tag: "search", query: "ts" })}>
        Search
      </button>
      {state._tag === "loading" && <p>Loading {state.query}</p>}
      {state._tag === "success" && (
        <ul>
          {state.items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}
      {state._tag === "failure" && <p role="alert">{state.error}</p>}
    </div>
  )
}

test("shows results after a search", async () => {
  const requests = fakeFetch()
  render(
    <StrictMode>
      <Search />
    </StrictMode>,
  )

  fireEvent.click(screen.getByRole("button", { name: "Search" }))
  expect(screen.getByText("Loading ts")).toBeTruthy()
  await act(async () => requests[0]!.respond(["typescript"]))

  expect(screen.getByRole("listitem").textContent).toBe("typescript")
  expect(requests).toHaveLength(1)
})

test("StrictMode remount aborts the first request and keeps the second", async () => {
  const requests = fakeFetch()
  render(
    <StrictMode>
      <Search initial={{ _tag: "loading", query: "ts" }} />
    </StrictMode>,
  )

  expect(requests.map((request) => request.signal.aborted)).toEqual([true, false])
  await act(async () => requests[1]!.respond(["typescript"]))

  expect(screen.getByRole("listitem").textContent).toBe("typescript")
  expect(screen.queryByRole("alert")).toBeNull()
})

const checkoutMachine = machine<{
  state: Cart
  event: CartEvent
  output: CartOutput
  deps: { readonly charge: () => Promise<void> }
}>()({
  initial: { _tag: "cart", items: 0 },
  states: {
    cart: {
      to: ["paying"],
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
      invoke: (task) =>
        task({
          run: (_, { deps }) => deps.charge(),
          done: "paid",
          fail: "paid",
        }),
    },
    paid: {},
  },
})

const Shop = ({ log }: { log: (line: string) => void }) => {
  const { state, send, can } = useMachine(checkoutMachine, {
    deps: {
      charge: () => {
        log("charge")
        return new Promise(() => {})
      },
    },
    onOutput: {
      toast: ({ message }) => log(`toast: ${message}`),
      track: ({ event }) => log(`track: ${event}`),
    },
  })
  return (
    <div>
      <button type="button" onClick={() => send({ _tag: "add" })}>
        Add
      </button>
      <button type="button" disabled={!can({ _tag: "pay" })} onClick={() => send({ _tag: "pay" })}>
        Pay
      </button>
      <p>{state._tag}</p>
    </div>
  )
}

test("a control follows what the machine can take", () => {
  render(<Shop log={() => {}} />)
  const pay = screen.getByRole("button", { name: "Pay" })
  expect(pay).toHaveProperty("disabled", true)

  fireEvent.click(screen.getByRole("button", { name: "Add" }))

  expect(pay).toHaveProperty("disabled", false)
})

test("inline `deps` and `onOutput` map stay fresh across re-renders without `useMemo`", () => {
  const first: Array<string> = []
  const second: Array<string> = []
  const { rerender } = render(
    <StrictMode>
      <Shop log={(line) => first.push(line)} />
    </StrictMode>,
  )
  fireEvent.click(screen.getByRole("button", { name: "Add" }))

  rerender(
    <StrictMode>
      <Shop log={(line) => second.push(line)} />
    </StrictMode>,
  )
  fireEvent.click(screen.getByRole("button", { name: "Pay" }))

  expect(screen.getByText("paying")).toBeTruthy()
  expect(first).toEqual(["toast: Added"])
  expect(second).toEqual(["toast: Paying", "track: pay", "charge"])
})

const AddButton = ({ target }: { target: Actor<Cart, CartEvent> }) => {
  const { send } = useActor(target)
  return (
    <button type="button" onClick={() => send({ _tag: "add" })}>
      Add
    </button>
  )
}

const Summary = ({ target }: { target: Actor<Cart, CartEvent> }) => {
  const { state, can } = useActor(target)
  return (
    <div>
      <p>{state._tag === "paid" ? "Paid" : `${state._tag}: ${state.items}`}</p>
      <button type="button" disabled={!can({ _tag: "pay" })}>
        Pay
      </button>
    </div>
  )
}

test("`useActor` shares one actor across components without a Provider", () => {
  const shared = actor(cartMachine, { onOutput: () => {} })

  render(
    <StrictMode>
      <AddButton target={shared} />
      <Summary target={shared} />
    </StrictMode>,
  )
  expect(screen.getByText("cart: 0")).toBeTruthy()
  expect(screen.getByRole("button", { name: "Pay" })).toHaveProperty("disabled", true)

  fireEvent.click(screen.getByRole("button", { name: "Add" }))

  expect(screen.getByText("cart: 1")).toBeTruthy()
  expect(screen.getByRole("button", { name: "Pay" })).toHaveProperty("disabled", false)
})

const CartView = ({ persist }: { persist: Persist }) => {
  const { state } = useMachine(cartMachine, {
    slot: persist("cart", CartZod),
    onOutput: () => {},
  })
  return <p>{state._tag === "paid" ? "Paid" : `${state._tag}: ${state.items} items`}</p>
}

test("the server renders the state before loading, and hydration then shows the saved state", async () => {
  localStorage.setItem("cart", JSON.stringify({ version: 0, state: { _tag: "cart", items: 2 } }))
  const container = document.createElement("div")
  // The server's slot has data too, like a cookie slot or Node's own `localStorage`.
  container.innerHTML = renderToString(
    <CartView persist={createPersister(localStorage, { version: 9 })} />,
  )
  document.body.append(container)
  expect(container.textContent).toBe("cart: 0 items")
  const recovered: Array<unknown> = []
  const logged = vi.spyOn(console, "error")

  const root = await act(async () =>
    hydrateRoot(container, <CartView persist={createPersister(localStorage)} />, {
      onRecoverableError: (error) => recovered.push(error),
    }),
  )

  expect(screen.getByText("cart: 2 items")).toBeTruthy()
  expect(recovered).toEqual([])
  expect(logged).not.toHaveBeenCalled()
  root.unmount()
})

test("lazy `initial` runs once across re-renders and bare event strings work in React", () => {
  const init = vi.fn<() => Cart>(() => ({ _tag: "cart", items: 1 }))
  const View = ({ label }: { label: string }) => {
    const { state, send, can } = useMachine(cartMachine, {
      initial: init,
      onOutput: () => {},
    })
    return (
      <button type="button" disabled={!can("pay")} onClick={() => send("pay")}>
        {label}:{state._tag}
      </button>
    )
  }
  const { rerender } = render(<View label="a" />)
  rerender(<View label="b" />)

  expect(init).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button", { name: "b:cart" }))
  expect(screen.getByRole("button", { name: "b:paying" })).toBeTruthy()
})

test("getter-form `deps: () => R` stays fresh across React re-renders", () => {
  const calls: Array<string> = []
  const View = ({ tag }: { tag: string }) => {
    const { send } = useMachine(checkoutMachine, {
      initial: { _tag: "cart", items: 1 },
      deps: () => ({
        charge: () => {
          calls.push(tag)
          return new Promise(() => {})
        },
      }),
      onOutput: { toast: () => {}, track: () => {} },
    })
    return (
      <button type="button" onClick={() => send("pay")}>
        Pay
      </button>
    )
  }

  const { rerender } = render(<View tag="v1" />)
  rerender(<View tag="v2" />)
  fireEvent.click(screen.getByRole("button", { name: "Pay" }))

  expect(calls).toEqual(["v2"])
})

test("`useMachine` returns `actor`, forwards `OutputMeta`, and works under StrictMode with scoped `effect` and `waitFor`", async () => {
  const deferred = Promise.withResolvers<string>()
  const metas: Array<{ readonly tag: string; readonly subscribed: boolean }> = []
  const scopedSignals: Array<AbortSignal> = []
  let capturedActor:
    | Actor<
        { readonly _tag: "idle" } | { readonly _tag: "saving" } | { readonly _tag: "done" },
        { readonly _tag: "save" },
        { readonly _tag: "notice"; readonly kind: string }
      >
    | undefined

  const saveMachine = machine<{
    state: { readonly _tag: "idle" } | { readonly _tag: "saving" } | { readonly _tag: "done" }
    event: { readonly _tag: "save" }
    output: { readonly _tag: "notice"; readonly kind: string }
  }>()({
    initial: "idle",
    effect: {
      session: {
        from: ["idle", "saving"],
        start: (_, { signal }) => {
          scopedSignals.push(signal)
        },
      },
    },
    states: {
      idle: {
        to: "saving",
        on: {
          save: (_, __, emit) => {
            emit({ _tag: "notice", kind: "started" })
            return "saving"
          },
        },
      },
      saving: {
        to: "done",
        detached: true,
        invoke: (task) =>
          task({
            run: () => deferred.promise,
            done: (_, __, emit) => {
              emit({ _tag: "notice", kind: "finished" })
              return "done"
            },
            fail: "done",
          }),
      },
      done: {},
    },
  })

  const View = () => {
    const {
      state,
      send,
      actor: running,
    } = useMachine(saveMachine, {
      onOutput: {
        notice: ({ kind }, meta) => metas.push({ tag: kind, subscribed: meta.subscribed }),
      },
    })
    capturedActor = running
    return (
      <button type="button" onClick={() => send("save")}>
        {state._tag}
      </button>
    )
  }

  const { unmount } = render(
    <StrictMode>
      <View />
    </StrictMode>,
  )

  // StrictMode double-mount aborted the first scoped effect and kept the second active.
  expect(scopedSignals.map((s) => s.aborted)).toEqual([true, false])
  expect(capturedActor).toBeDefined()

  const settled = capturedActor!.waitFor("done")

  fireEvent.click(screen.getByRole("button", { name: "idle" }))
  expect(screen.getByRole("button", { name: "saving" })).toBeTruthy()
  expect(metas).toEqual([{ tag: "started", subscribed: true }])

  // The whole saving state stays active until its invoice settles.
  unmount()
  expect(scopedSignals[1]!.aborted).toBe(false)

  deferred.resolve("ok")
  const finalState = await settled
  expect(finalState).toEqual({ _tag: "done" })
  expect(scopedSignals[1]!.aborted).toBe(true)
  expect(metas).toEqual([
    { tag: "started", subscribed: true },
    { tag: "finished", subscribed: false },
  ])
})

test("`useActor` with `select` skips unrelated updates, tracks captured props and actor swaps, and keeps `can` stable across unrelated renders", () => {
  const actorA = actor(cartMachine, { onOutput: () => {} })
  const actorB = actor(cartMachine, { initial: { _tag: "paying", items: 3 }, onOutput: () => {} })
  let tagRenders = 0
  let derivedRenders = 0
  const seenCans: Array<unknown> = []

  const TagBadge = ({ target, prefix }: { target: Actor<Cart, CartEvent>; prefix: string }) => {
    tagRenders += 1
    const { state: label } = useActor(target, (s) => `${prefix}:${s._tag}`)
    return <p>tag:{label}</p>
  }

  const DerivedView = ({ target }: { target: Actor<Cart, CartEvent> }) => {
    derivedRenders += 1
    // Inline selector returning a new object must NOT trigger a `useSyncExternalStore` render loop.
    const { state } = useActor(target, (s) => ({ tag: s._tag }))
    return <p>derived:{state.tag}</p>
  }

  const CanTracker = ({ target, tick }: { target: Actor<Cart, CartEvent>; tick: number }) => {
    const { can } = useActor(target)
    seenCans.push(can)
    return <p>tick:{tick}</p>
  }

  const { rerender } = render(
    <>
      <TagBadge target={actorA} prefix="v1" />
      <DerivedView target={actorA} />
      <CanTracker target={actorA} tick={1} />
    </>,
  )
  expect(tagRenders).toBe(1)
  expect(derivedRenders).toBe(1)
  expect(screen.getByText("tag:v1:cart")).toBeTruthy()
  expect(screen.getByText("derived:cart")).toBeTruthy()

  // Changing captured prop `prefix` updates the selected slice immediately; `can` stays stable on unchanged state; `DerivedView` renders once without looping.
  rerender(
    <>
      <TagBadge target={actorA} prefix="v2" />
      <DerivedView target={actorA} />
      <CanTracker target={actorA} tick={2} />
    </>,
  )
  expect(seenCans[0]).toBe(seenCans[1])
  expect(tagRenders).toBe(2)
  expect(derivedRenders).toBe(2)
  expect(screen.getByText("tag:v2:cart")).toBeTruthy()

  // Adding an item updates `items` without changing `_tag`: `TagBadge` skips re-render; `DerivedView` (fresh object selector) updates once without looping; `can` updates.
  act(() => actorA.send("add"))
  expect(tagRenders).toBe(2)
  expect(derivedRenders).toBe(3)
  expect(seenCans[2]).not.toBe(seenCans[1])

  // Moving to `paying` changes `_tag`: `TagBadge` re-renders once.
  act(() => actorA.send("pay"))
  expect(tagRenders).toBe(3)
  expect(derivedRenders).toBe(4)
  expect(screen.getByText("tag:v2:paying")).toBeTruthy()

  // Swapping the `running` actor prop switches subscriptions cleanly to `actorB`.
  rerender(
    <>
      <TagBadge target={actorB} prefix="v2" />
      <DerivedView target={actorB} />
      <CanTracker target={actorB} tick={3} />
    </>,
  )
  expect(screen.getByText("tag:v2:paying")).toBeTruthy()

  act(() => actorB.send("confirm"))
  expect(screen.getByText("tag:v2:paid")).toBeTruthy()
  expect(screen.getByText("derived:paid")).toBeTruthy()
})

test("A layout effect can wait for the saved tag before React subscribes", async () => {
  const controller = new AbortController()
  let waiting: Promise<unknown> | undefined
  const View = () => {
    const { state, actor: running } = useMachine(cartMachine, {
      slot: { load: () => ({ _tag: "paid" }), save: () => {} },
      onOutput: () => {},
    })
    useLayoutEffect(() => {
      waiting = running.waitFor("paid", { signal: controller.signal })
    }, [running])
    return <p>{state._tag}</p>
  }
  render(<View />)
  expect(screen.getByText("paid")).toBeTruthy()
  controller.abort()
  await expect(waiting).resolves.toEqual({ _tag: "paid" })
})

const updates = machine<{
  state: { _tag: "online" }
  event: never
  deps: { stream: Promise<void> }
}>()({
  initial: { _tag: "online" },
  states: { online: { to: [] } },
  work: (_, { run }) => run("updates", ({ deps }) => deps.stream),
})

test("An existing subscription reports its failure to the latest committed error handler", async () => {
  const stream = Promise.withResolvers<void>()
  const View = ({ channel }: { channel: string }) => {
    const [message, setMessage] = useState("")
    useMachine(updates, {
      deps: { stream: stream.promise },
      onError: (error) => setMessage(channel + " " + String(error)),
    })
    return <p role="alert">{message}</p>
  }
  const { rerender } = render(<View channel="first" />)
  rerender(<View channel="second" />)
  await act(async () => stream.reject(new Error("offline")))
  expect(screen.getByRole("alert").textContent).toBe("second Error: offline")
})

test("Without an error handler a background failure is rethrown on a microtask", async () => {
  const stream = Promise.withResolvers<void>()
  const View = () => {
    const { state } = useMachine(updates, { deps: { stream: stream.promise } })
    return <p>{state._tag}</p>
  }
  render(<View />)
  const tasks: Array<() => void> = []
  vi.stubGlobal("queueMicrotask", (task: () => void) => tasks.push(task))
  const error = new Error("offline")
  stream.reject(error)
  await expect(stream.promise).rejects.toBe(error)
  expect(() => {
    for (const task of tasks) task()
  }).toThrow(error)
})
