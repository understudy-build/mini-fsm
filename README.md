<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="" src="docs/images/logo.svg" width="88">
  </picture>
  <br>
  mini-fsm
</h1>

A finite state machine over TypeScript tagged unions, in 2.2 kB minified (1.1 kB gzipped). States, events, and optional outputs are plain objects with a `_tag`. Adapters for React, Vue, Solid 2, and Svelte 5 live at subpaths, alongside `/persist` (Standard Schema storage) and `/verify` (breadth-first model checker).

## Quick start

```sh
pnpm add @understudy-build/mini-fsm
```

Define states and events as tagged unions, declare legal edges in `to`, and attach ongoing async work in `run`:

```ts
import { actor, machine } from "@understudy-build/mini-fsm"

type State =
  | { readonly _tag: "idle" }
  | { readonly _tag: "loading"; readonly query: string }
  | { readonly _tag: "success"; readonly query: string; readonly items: ReadonlyArray<string> }
  | { readonly _tag: "failure"; readonly query: string; readonly error: string }

type Event =
  | { readonly _tag: "search"; readonly query: string }
  | { readonly _tag: "resolve"; readonly items: ReadonlyArray<string> }
  | { readonly _tag: "reject"; readonly error: string }

export const searchMachine = machine<State, Event>()({
  initial: { _tag: "idle" },
  on: {
    search: (_, event) => ({ _tag: "loading", query: event.query }),
  },
  states: {
    idle: { to: ["loading"] },
    loading: {
      to: ["success", "failure"],
      on: {
        resolve: (state, event) => ({ _tag: "success", query: state.query, items: event.items }),
        reject: (state, event) => ({ _tag: "failure", query: state.query, error: event.error }),
      },
      restart: ["search"],
      run: async (state, { send, signal }) => {
        const res = await fetch(`/search?q=${encodeURIComponent(state.query)}`, { signal })
        send({ _tag: "resolve", items: parseItems(await res.json()) })
      },
      catch: (error) => ({ _tag: "reject", error: String(error) }),
    },
    success: { to: ["loading"] },
    failure: { to: ["loading"] },
  },
})

const search = actor(searchMachine)
const stop = search.subscribe((state) => console.log(state._tag))
search.send({ _tag: "search", query: "ts" })
```

`machine<State, Event>()` is curried so TypeScript infers the literal `graph` from `to`. Leaving `loading` or restarting it on a second `search` aborts `signal` and drops late sends or errors from the old request.

## Transitions and guards

Each state's `to` lists the other states it may move to (`[]` marks a final state). Same-tag updates are always allowed; returning `state` unchanged refuses the event.

Compile-time checks fail the build when:

- `states` misses a tag from `State` or adds an unknown one
- `to` names an unknown tag or the state itself
- a state handler returns a tag outside `to`
- a top-level `on` handler returns a tag forbidden by any state's `to`
- `on` or `restart` names an unknown event
- `catch` is defined without `run`

At construction time, `machine` throws if `restart` names an event the state does not handle. At runtime, untyped code that returns a tag outside `to` throws `IllegalTransition` (`from`, `to`, `event`).

Use `Variant` to type a handler shared across a subset of states (when top-level `on` would conflict with a final state):

```ts
import type { Variant } from "@understudy-build/mini-fsm"

const search = (_: State, event: Variant<Event, "search">): Variant<State, "loading"> => ({
  _tag: "loading",
  query: event.query,
})
```

### Pure steps and `can`

`machine.transition(state, event)` is pure, narrows `step.state` to `K | G[K]` when `state` is narrowed, and returns a `Step`:

| Step                                  | Meaning                                                 |
| ------------------------------------- | ------------------------------------------------------- |
| `{ _tag: "ignored" }`                 | no handler for the event in this state                  |
| `{ _tag: "refused", outputs }`        | guard returned `state` (even for a `restart` event)     |
| `{ _tag: "stayed", state, outputs }`  | same tag, new object; running `run` keeps going         |
| `{ _tag: "entered", state, outputs }` | new tag, or event listed in `restart`; `run` (re)starts |

`can(state, event)` is `true` for `stayed` and `entered`, and `false` for `ignored` and `refused`. It discards outputs, so UI controls can derive `disabled` directly from machine rules:

```tsx
<button disabled={!can({ _tag: "pay" })} onClick={() => send({ _tag: "pay" })}>
  Pay
</button>
```

`searchMachine.graph` exposes the declared `to` map at runtime (for example, `graph[state._tag].length === 0` identifies final states). Effect's `Schema.TaggedStruct` and `Data.TaggedEnum` produce `_tag` directly.

## Ongoing work (`run`) vs one-shot outputs (`emit`)

Side effects split into two channels:

- `run` belongs to **being in a state**. It starts on enter, restore, and first subscribe, stays alive across same-tag `stayed` updates, restarts on `restart`, and aborts `signal` on exit or last unsubscribe.
- `emit` belongs to **one event firing**. It produces typed data collected in `step.outputs`, fires once per `send` (including `stayed` and `refused`), and never replays on restore, subscribe, `can`, or `verify`.

```ts
type Cart =
  | { readonly _tag: "cart"; readonly items: ReadonlyArray<string> }
  | { readonly _tag: "paying"; readonly items: ReadonlyArray<string> }
  | { readonly _tag: "paid" }

type CartEvent =
  | { readonly _tag: "add"; readonly item: string }
  | { readonly _tag: "pay" }
  | { readonly _tag: "confirm" }

type CartOutput =
  | { readonly _tag: "toast"; readonly message: string }
  | { readonly _tag: "track"; readonly event: string; readonly items: number }

export const cartMachine = machine<Cart, CartEvent, CartOutput>()({
  initial: { _tag: "cart", items: [] },
  states: {
    cart: {
      to: ["paying"],
      on: {
        add: (state, event, emit) => {
          emit({ _tag: "toast", message: `Added ${event.item}` })
          return { ...state, items: [...state.items, event.item] }
        },
        pay: (state, _, emit) => {
          if (state.items.length === 0) {
            emit({ _tag: "toast", message: "Your cart is empty" })
            return state
          }
          emit({ _tag: "track", event: "pay", items: state.items.length })
          return { _tag: "paying", items: state.items }
        },
      },
    },
    paying: {
      to: ["paid"],
      on: { confirm: () => ({ _tag: "paid" }) },
      run: async (state, { send, signal }) => {
        await charge(state.items, { signal })
        send({ _tag: "confirm" })
      },
    },
    paid: { to: [] },
  },
})
```

Declaring `Output` makes `onOutput` required when creating an actor or binding a framework adapter:

```ts
const assertNever = (value: never): never => {
  throw new Error(`Unhandled output: ${JSON.stringify(value)}`)
}

const cart = actor(cartMachine, {
  onOutput: (output) => {
    switch (output._tag) {
      case "toast":
        return toast(output.message)
      case "track":
        return track(output.event, { items: output.items })
      default:
        return assertNever(output)
    }
  },
})
```

Pure tests assert on `step.outputs` directly without mocks, and `machine.run(state, scope)` returns a `Promise<void>` you can `await` in unit tests. Calling `emit` after its handler returns throws.

## Frameworks

Every adapter exports a local binding (`useMachine` / `createMachine`) and a shared actor binding (`useActor` / `createActor`).

### React

```tsx
import { useActor, useMachine } from "@understudy-build/mini-fsm/react"

const CartView = () => {
  const [state, send, can] = useMachine(cartMachine, {
    onOutput: (output) => {
      switch (output._tag) {
        case "toast":
          return toast(output.message)
        case "track":
          return track(output.event, { items: output.items })
        default:
          return assertNever(output)
      }
    },
  })

  return (
    <button disabled={!can({ _tag: "pay" })} onClick={() => send({ _tag: "pay" })}>
      Pay ({state._tag})
    </button>
  )
}
```

`initial` and `slot` are read once like `useState`. Each step, `onOutput`, `onStep`, and new `run` reads the latest render's `machine` and callbacks, so inline callbacks stay fresh without `useCallback` or `useMemo`. Share an actor across components with `useActor(sharedActor)` (or pass an `Actor` through React Context so only consumers calling `useActor` re-render).

### Vue

```vue
<script setup lang="ts">
import { useMachine } from "@understudy-build/mini-fsm/vue"

const [state, send, can] = useMachine(searchMachine)
</script>

<template>
  <button @click="send({ _tag: 'search', query: 'ts' })">Search</button>
  <ul v-if="state._tag === 'success'">
    <li v-for="item in state.items" :key="item">{{ item }}</li>
  </ul>
</template>
```

`state` is a `Readonly<ShallowRef<State>>` and `can` tracks `state.value`. Inside a component, `run` starts on mount; inside an `effectScope` outside a component (such as a Pinia store), subscription starts immediately and cleans up on `onScopeDispose`. Use `useActor(shared)` for shared actors.

### Solid

```tsx
import { createActor, createMachine } from "@understudy-build/mini-fsm/solid"

const [state, send, can] = createMachine(searchMachine)
```

Requires Solid 2 and `@solidjs/web`. `state()` is an accessor, `can(event)` tracks it, and `run` starts on `onSettled`.

### Svelte

```svelte
<script lang="ts">
  import { createMachine } from "@understudy-build/mini-fsm/svelte"

  const search = createMachine(searchMachine)
</script>

<button onclick={() => search.send({ _tag: "search", query: "ts" })}>Search</button>
{#if search.state._tag === "success"}
  {#each search.state.items as item (item)}<li>{item}</li>{/each}
{/if}
```

Requires Svelte 5.7. Read `search.state` on the object (destructuring breaks reactivity). `run` stays active while a template or `$effect` reads `state` or calls `can`. Use `createActor(shared)` with runes, or `actor(searchMachine)` and `$search` with Svelte stores.

## Persisting state (`/persist`)

`actor(machine, { initial?, slot? })` and all adapters take a `Slot` (`{ load, save, clear? }`). `/persist` creates slots over Web Storage validated with any synchronous [Standard Schema](https://standardschema.dev) (Zod, Valibot, ArkType, or Effect Schema via `Schema.toStandardSchemaV1`):

```ts
import { actor } from "@understudy-build/mini-fsm"
import { createPersister } from "@understudy-build/mini-fsm/persist"
import { z } from "zod"

const CartSchema = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("cart"), items: z.array(z.string()) }),
  z.object({ _tag: z.literal("paying"), items: z.array(z.string()), attempt: z.string() }),
])

const persist = createPersister("local", {
  onDiscard: (key, reason) => console.warn(`Dropped ${key}: ${reason._tag}`),
})

const cartSlot = persist("cart", CartSchema, { version: 1 })
export const cart = actor(cartMachine, { slot: cartSlot, onOutput })
```

Key rules:

- `"local"` and `"session"` return `undefined` during SSR (safe on Node 25) and catch `SecurityError` in restricted iframes. You can also pass any `{ getItem, setItem, removeItem }` storage or `undefined`.
- `schema` is the persistence boundary on both load and save. Leaving `paid` out of `CartSchema` removes the key when entering `paid` without firing `onDiscard`, so the next visit starts from `initial`.
- `onDiscard` fires with `{ _tag: "load" | "json" | "save", error }`, `{ _tag: "version", found }`, or `{ _tag: "invalid", issues }`. A write failure (such as quota exceeded) removes the key and never throws out of `send`.
- Bump `{ version }` per key without invalidating other keys on the same persister. Call `cartSlot.clear()` to wipe stored data on logout.
- States must survive `JSON.stringify` with no schema input/output transformation. Async schemas throw an error naming the key.
- Restoring runs no handler or output, but `run` starts again on subscribe. Carry an idempotency key (such as `attempt: crypto.randomUUID()`) on states whose `run` performs non-idempotent requests.
- Create one actor per key and share it via `useActor` / `createActor`; two actors on the same key overwrite each other.

### Async backends

`load` is synchronous. For IndexedDB or AsyncStorage, read before creating the actor and wrap a custom `Slot`:

```ts
import type { Slot } from "@understudy-build/mini-fsm"
import { get, set } from "idb-keyval"

const parsed = CartSchema.safeParse(await get("cart"))
const slot: Slot<Cart> = {
  load: () => (parsed.success ? parsed.data : undefined),
  save: (state) => void set("cart", state).catch(report),
}
```

### Server rendering

| Adapter | SSR and hydration behavior                                                                  |
| ------- | ------------------------------------------------------------------------------------------- |
| React   | `getServerSnapshot` renders `actor.initial`, then client switches to the loaded state       |
| Vue     | `slot` is skipped on SSR; hydration renders `actor.initial`, then syncs on mount            |
| Solid   | `slot` is skipped on SSR; hydration renders `actor.initial`, then syncs on settle           |
| Svelte  | renders the slot's state on both sides; with `"local"`/`"session"` on SSR, patches in place |

## Server workflows

For database-backed workflows, skip `actor`, call `transition`, guard writes with optimistic locking, and store `step.outputs` in an outbox table inside the same transaction:

```ts
const step = orderMachine.transition(row.state, event)
if (step._tag === "ignored" || step._tag === "refused") return fail(step._tag)

await db.transaction(async (tx) => {
  const saved = await tx
    .update(orders)
    .set({ state: step.state, version: row.version + 1 })
    .where(and(eq(orders.id, id), eq(orders.version, row.version)))
  if (saved.rowCount === 0) throw new Conflict()
  if (step.outputs.length > 0) await tx.insert(outbox).values(step.outputs)
})
```

## Verifying (`/verify`)

`verify` explores every reachable state breadth first and returns the shortest trace that breaks any invariant:

```ts
import { verify } from "@understudy-build/mini-fsm/verify"

const report = verify(jobMachine, {
  events: [{ _tag: "start" }, { _tag: "fail" }, { _tag: "retry" }],
  invariants: { "at most 3 attempts": (job) => !("attempt" in job) || job.attempt <= 3 },
})
```

`events` also accepts a function `(state) => events` for state-dependent payloads. Optional settings: `from` (defaults to `machine.initial`), `depth` (`12`), `maxStates` (`10_000`), and `key` (sorted-key JSON by default).

| Report                                             | Meaning                                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------------- |
| `{ _tag: "verified", states }`                     | search finished, every state tag was reached, none was stuck, all invariants held |
| `{ _tag: "incomplete", states, unreached, stuck }` | invariants held, but some states were never reached or had no sample way out      |
| `{ _tag: "partial", states, reason, limit }`       | nothing broke, but `depth` or `maxStates` cut the search off                      |
| `{ _tag: "broken", invariant, initial, trace }`    | shortest list of `{ event, state }` breaking `invariant`                          |

## Execution order

- Step order: abort old `run` (on `entered`) -> commit `state` -> `slot.save(state)` -> `onStep` -> listeners -> `onOutput` -> start new `run` (if subscribed).
- `ignored` only calls `onStep`. `refused` only calls `onStep` and `onOutput` and leaves any active `run` alone.
- Re-entrant `send` calls (from `run`, listeners, `onStep`, or `onOutput`) queue until the current step finishes, including `run`. Queued sends from an aborted `run` are dropped on dequeue.
- An error thrown or rejected by `run` goes to `catch`, or becomes an unhandled rejection in `actor`. Errors thrown by listeners, handlers, `onStep`, or `onOutput` during `run`'s `send` are rethrown on a microtask so they never reach `catch`.
- Activities only run while at least one subscriber is attached, keeping unmounted actors, React StrictMode, and SSR free of side effects.

There is no context, nesting, or parallel states. All data lives on the state variant.

## API

| Export                                         | Signature                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `machine<State, Event, Output = never>()(def)` | `{ initial, graph, transition(state, event) => Step, can(state, event), run(state, scope) => Promise }`       |
| `actor(machine, options?)`                     | `{ initial, get(), send(event), can(event, at?), subscribe(listener) }`                                       |
| `Slot<State, Saved = State>`                   | `{ load() => State \| undefined, save(state: Saved), clear?() }`                                              |
| `IllegalTransition`                            | `Error` with `_tag`, `name`, `from`, `to`, `event`                                                            |
| `Variant`, `StateOf`, `EventOf`, `OutputOf`    | type helpers to narrow variants and extract unions from a `Machine` or `Actor`                                |
| `/persist` `createPersister(target, options?)` | `(key, schema, { version? }) => PersistedSlot`; `target` is `"local"`, `"session"`, `Storage`, or `undefined` |
| `/verify` `verify(machine, options)`           | `{ _tag: "verified" \| "incomplete" \| "partial" \| "broken", ... }`                                          |
| `/react` `useMachine` / `useActor`             | `[state, send, can]`                                                                                          |
| `/vue` `useMachine` / `useActor`               | `[Readonly<ShallowRef<state>>, send, can]`                                                                    |
| `/solid` `createMachine` / `createActor`       | `[Accessor<state>, send, can]`                                                                                |
| `/svelte` `createMachine` / `createActor`      | `{ state, send, can }`                                                                                        |

Minified sizes: core 2.2 kB (1.1 kB gz), adapters 270 to 690 B, `/persist` 0.9 kB, `/verify` 1.4 kB. Zero runtime dependencies.

## Licence

MIT
