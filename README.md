<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="" src="docs/images/logo.svg" width="88">
  </picture>
  <br>
  mini-fsm
</h1>

A finite state machine over TypeScript tagged unions, in 6.6 kB minified (2.8 kB gzipped). States, events, and optional outputs are plain objects with a `_tag`. Adapters for React, Vue, Solid 2, and Svelte 5 live at subpaths, alongside `/persist` (Standard Schema storage) and `/verify` (breadth-first model checker).

## Quick start

```sh
pnpm add @understudy-build/mini-fsm
```

Define states, events, outputs, and dependencies as types, declare legal edges in `to`, and keep machines as module constants:

```ts
import { actor, machine, matches } from "@understudy-build/mini-fsm"

type Payment =
  | { readonly _tag: "idle" }
  | { readonly _tag: "paying"; readonly invoice: string }
  | { readonly _tag: "confirming"; readonly invoice: string }
  | { readonly _tag: "redirecting"; readonly invoice: string }

type PaymentEvent = { readonly _tag: "pay"; readonly invoice: string } | { readonly _tag: "cancel" }

type PaymentOutput =
  | { readonly _tag: "redirect"; readonly url: string }
  | { readonly _tag: "payFailed"; readonly error: unknown }

type PaymentDeps = {
  readonly pay: (
    invoice: string,
    options: { readonly signal: AbortSignal },
  ) => Promise<"paid" | "challenged">
  readonly confirm: (
    invoice: string,
    options: { readonly signal: AbortSignal },
  ) => Promise<{ readonly _tag: "paid" } | { readonly _tag: "redirect"; readonly url: string }>
}

export const isPaymentBusy = (state: Payment) => matches(state, "paying", "confirming")

export const paymentMachine = machine<{
  state: Payment
  event: PaymentEvent
  output: PaymentOutput
  deps: PaymentDeps
}>()({
  initial: { _tag: "idle" },
  on: {
    cancel: {
      from: ["paying", "confirming"],
      handle: () => ({ _tag: "idle" }),
    },
  },
  states: {
    idle: {
      to: ["paying"],
      on: { pay: (_, { invoice }) => ({ _tag: "paying", invoice }) },
    },
    paying: {
      to: ["idle", "confirming"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.pay(invoice, { signal }),
          done: ({ invoice }, result) =>
            result === "challenged" ? { _tag: "confirming", invoice } : { _tag: "idle" },
          fail: (_, error, emit) => {
            emit({ _tag: "payFailed", error })
            return { _tag: "idle" }
          },
        }),
    },
    confirming: {
      to: ["idle", "redirecting"],
      invoke: (task) =>
        task({
          run: ({ invoice }, { deps, signal }) => deps.confirm(invoice, { signal }),
          done: ({ invoice }, result, emit) => {
            if (result._tag === "paid") return { _tag: "idle" }
            emit({ _tag: "redirect", url: result.url })
            return { _tag: "redirecting", invoice }
          },
          fail: (_, error, emit) => {
            emit({ _tag: "payFailed", error })
            return { _tag: "idle" }
          },
        }),
    },
    redirecting: {
      to: ["idle"],
      after: {
        ms: 10_000,
        to: () => ({ _tag: "idle" }),
      },
    },
  },
})

const payment = actor(paymentMachine, {
  deps: { pay, confirm },
  onOutput: {
    redirect: ({ url }) => window.location.assign(url),
    payFailed: ({ error }) => showError(error),
  },
})
const stop = payment.subscribe((state) => console.log(state._tag))
payment.send({ _tag: "pay", invoice: "inv-42" })
```

`machine<{ state, event, output?, deps? }>()` is curried so TypeScript infers the literal `graph`, scoped `on` state lists, and each `invoke` result type while keeping `deps` out of pure transition handlers.

## Transitions, guards, and scoped `on`

Each state's `to` lists the other states it may move to (`[]` marks a final state). Same-tag updates are always allowed; returning `state` unchanged refuses the event.

Use top-level `on` to share one handler across a subset of states without duplicating it or reaching for `Variant` casts:

```ts
on: {
  cancel: {
    from: ["paying", "confirming"],
    handle: (state) => (state.invoice === "locked" ? undefined : { _tag: "idle" }),
  },
}
```

A state's own `on` overrides a scoped handler for the same event. `handle` receives `state` narrowed to `from` (or use `from: "*"` for machine-wide events), returns `undefined` to refuse, and checks target tags against every state in `from`.

Compile-time checks fail the build when:

- `states` misses a tag from `state` or adds an unknown one
- `to` names an unknown tag or the state itself
- a state handler, `invoke.done`/`fail`, or `after.to` returns a tag outside `to`
- a scoped `on` handler returns a tag forbidden by any state in `from`, or a top-level scoped `run` names an unknown state tag
- `on` or `restart` names an unknown event
- `catch` is defined without `run`, or per-state `invoke` is combined with per-state `run`
- `machine.done(state, result)` passes a wrong result type for a narrowed invoking state
- `actor` or an adapter omits `deps` or `onOutput` when declared, or misses a key in an `onOutput` map

At construction time, `machine` throws if `restart` names an event the state does not handle. At runtime, untyped code that returns a tag outside `to` throws `IllegalTransition` (`from`, `to`, `trigger`).

### Pure steps and `can`

`machine.transition(state, event)`, `machine.done(state, result)`, `machine.fail(state, error)`, and `machine.after(state)` are pure and return a `Step`:

| Step                                  | Meaning                                                      |
| ------------------------------------- | ------------------------------------------------------------ |
| `{ _tag: "ignored" }`                 | no handler for the trigger in this state                     |
| `{ _tag: "refused", outputs }`        | guard returned `state` (even for a `restart` or `key` event) |
| `{ _tag: "stayed", state, outputs }`  | same tag, new object; running activity/timer keeps going     |
| `{ _tag: "entered", state, outputs }` | new tag, or activity/timer restarted via `restart` / `key`   |

`can(state, event)` is `true` for `stayed` and `entered`, and `false` for `ignored` and `refused`. It discards outputs, so UI controls can derive `disabled` directly from machine rules. Events with no required fields beyond `_tag` (including optional-only payloads) accept bare tag strings everywhere an event is expected (`send("cancel")`, `can("pay")`, `transition(state, "retry")`), while events with required fields still require the object.

Use `matches(state, ...tags)` as a narrowing type guard and `match(state, handlers)` for exhaustive branching returning the union of all arm results:

```tsx
match(payment, {
  idle: () => <button onClick={() => send({ _tag: "pay", invoice })}>Pay</button>,
  paying: ({ invoice }) => <Spinner label={`Paying ${invoice}`} />,
  confirming: () => <Spinner label="Confirming" />,
  redirecting: () => <p>Redirecting...</p>,
})
```

`machine.graph` exposes the declared `to` map at runtime (for example, `graph[state._tag].length === 0` identifies final states). Effect's `Schema.TaggedStruct` and `Data.TaggedEnum` produce `_tag` directly.

## Async work (`invoke` vs `run`), timers (`after`), and outputs (`emit`)

Side effects split into four channels:

- `invoke` belongs to **single-shot async work** (requests, mutations). It runs `run(state, { deps?, signal })`, requires `fail`, and routes settlement back through `done` or `fail` using the latest state while the entry `signal` is live. Returning the same tag (new object) from `done`/`fail` restarts the invoke; setting `key: (state) => unknown` restarts it on same-tag `on` updates when `Object.is` changes; setting `abortOnUnsubscribe: false` lets an active mutation finish, persist, and emit outputs after unmount without starting any chained state's work (call `actor.stop()` to force-abort).
- `after` belongs to **declarative timers** (`{ ms, to, key? }`). `ms` accepts `number | undefined` or `(state) => number | undefined` for dynamic backoff or conditional timers (`undefined` or `Infinity` pauses or skips scheduling; negative or `NaN` values throw `RangeError`; delays above 24.8 days chunk cleanly). Omitting `key` keeps a deadline timer running across same-tag updates (and coexists with `invoke` for request timeouts); providing `key` resets the timer whenever `key` changes (debouncing).
- `run` belongs to **multi-event ongoing activities** (upload progress, WebSockets, DOM observers). Per-state `run` receives `{ deps?, send, signal }`, pairs with optional `catch` and `restart`, and is mutually exclusive with per-state `invoke`. Top-level scoped `run: { [name]: { from, start, catch? } }` starts when entering `from` (or `"*"`), stays alive across transitions within `from` (including `invoke` states and `restart` events), and aborts on leaving `from`, last unsubscribe, or `actor.stop()`.
- `emit` belongs to **one-shot transition outputs** (toasts, analytics, redirects). Handlers queue typed data into `step.outputs`; actors dispatch each output once per step through `onOutput` (either an exhaustive `{ [tag]: handler }` map or a single `(output, meta) => void` function). Each handler receives `meta: { subscribed: boolean }` so UI side effects like toasts can check whether a subscriber is still mounted when an `abortOnUnsubscribe: false` invoke settles. Outputs never replay on restore, subscribe, `can`, or `verify`.

### Awaiting steps with `waitFor`

`actor.waitFor(predicate, { signal? })` resolves with the first `StepRecord` (`{ prev, trigger, step }`) matching `predicate` (or a type guard narrowing the record). It does not count as a subscriber and never starts activities on its own; `actor.stop()` rejects pending waiters with `ActorStopped` while remaining restartable on a later `subscribe`.

```ts
const settled = running.waitFor((r) => r.step._tag === "entered" && r.step.state._tag === "saved", {
  signal,
})
running.send("save")
const record = await settled
```

Three caller rules keep `waitFor` race-free:

1. Register `waitFor` **before** calling `send` so follow-up steps produced inside the same synchronous drain are not missed.
2. When waiting for a state that may already hold, check first: `matches(running.get(), "idle") || await running.waitFor(...)`.
3. Pass `{ signal }` when awaiting across unmount of an `abortOnUnsubscribe: true` invoke or an inert actor with no subscribers.

### Debounced auto-save queue

`after.key` + `invoke.key` + `abortOnUnsubscribe: false` handle debounced save queues without external hooks or internal events:

```ts
type AutoSave =
  | { readonly _tag: "idle" }
  | { readonly _tag: "editing"; readonly draft: string; readonly rev: number }
  | { readonly _tag: "saving"; readonly current: string; readonly queued?: string }
  | { readonly _tag: "failed"; readonly draft: string }

export const autoSaveMachine = machine<{
  state: AutoSave
  event: { readonly _tag: "edit"; readonly draft: string } | { readonly _tag: "retry" }
  deps: { readonly save: (draft: string, signal: AbortSignal) => Promise<void> }
}>()({
  initial: { _tag: "idle" },
  states: {
    idle: {
      to: ["editing"],
      on: { edit: (_, { draft }) => ({ _tag: "editing", draft, rev: 1 }) },
    },
    editing: {
      to: ["saving"],
      on: { edit: (s, { draft }) => ({ _tag: "editing", draft, rev: s.rev + 1 }) },
      after: {
        ms: 1_500,
        key: (s) => s.rev,
        to: (s) => ({ _tag: "saving", current: s.draft }),
      },
    },
    saving: {
      to: ["idle", "failed"],
      on: { edit: (s, { draft }) => ({ ...s, queued: draft }) },
      invoke: (task) =>
        task({
          run: ({ current }, { deps, signal }) => deps.save(current, signal),
          key: (s) => s.current,
          abortOnUnsubscribe: false,
          done: (s) =>
            s.queued !== undefined ? { _tag: "saving", current: s.queued } : { _tag: "idle" },
          fail: (s) => ({ _tag: "failed", draft: s.queued ?? s.current }),
        }),
    },
    failed: {
      to: ["saving", "editing"],
      on: {
        retry: (s) => ({ _tag: "saving", current: s.draft }),
        edit: (_, { draft }) => ({ _tag: "editing", draft, rev: 1 }),
      },
    },
  },
})
```

## Frameworks

Every adapter exports a local binding (`useMachine` / `createMachine`, which also exposes the underlying `actor` as the 4th tuple slot in React/Vue/Solid or `.actor` in Svelte for `waitFor` and `stop`) and a shared actor binding (`useActor` / `createActor`). `deps` accepts either an object or a `() => deps` getter (useful in setup-once frameworks when dependencies come from reactive props).

### React

```tsx
import { useActor, useMachine } from "@understudy-build/mini-fsm/react"

const PaymentView = () => {
  const [payment, send, can] = useMachine(paymentMachine, {
    deps: { pay, confirm },
    onOutput: {
      redirect: ({ url }) => window.location.assign(url),
      payFailed: ({ error }) => toast.error(String(error)),
    },
  })

  return (
    <button
      disabled={!can({ _tag: "pay", invoice: "inv-42" })}
      onClick={() => send({ _tag: "pay", invoice: "inv-42" })}
    >
      Pay ({payment._tag})
    </button>
  )
}
```

`fsm`, `initial` (which also accepts a lazy `() => State` initializer), and `slot` are read once on mount like `useState`. Each step, `deps`, `onOutput`, and `onStep` reads the latest render's values, so inline handlers and dependencies stay fresh without `useCallback` or `useMemo`. Share an actor across components with `useActor(sharedActor)`.

### Vue

```vue
<script setup lang="ts">
import { useMachine } from "@understudy-build/mini-fsm/vue"

const [state, send, can] = useMachine(paymentMachine, {
  deps: () => ({ pay: props.pay, confirm: props.confirm }),
  onOutput: { redirect, payFailed },
})
</script>
```

`state` is a `Readonly<ShallowRef<State>>` and `can` tracks `state.value`. Inside a component, activities start on mount; inside an `effectScope` outside a component (such as a Pinia store), subscription starts immediately and cleans up on `onScopeDispose`. Use `useActor(shared)` for shared actors.

### Solid

```tsx
import { createActor, createMachine } from "@understudy-build/mini-fsm/solid"

const [state, send, can] = createMachine(paymentMachine, { deps, onOutput })
```

Requires Solid 2 and `@solidjs/web`. `state()` is an accessor, `can(event)` tracks it, and activities start on `onSettled`.

### Svelte

```svelte
<script lang="ts">
  import { createMachine } from "@understudy-build/mini-fsm/svelte"

  const payment = createMachine(paymentMachine, { deps, onOutput })
</script>

<button onclick={() => payment.send({ _tag: "pay", invoice: "inv-42" })}>Pay</button>
```

Requires Svelte 5.7. Read `payment.state` on the object (destructuring breaks reactivity). Activities stay active while a template or `$effect` reads `state` or calls `can`. Use `createActor(shared)` with runes, or `actor(paymentMachine, ...)` and `$payment` with Svelte stores.

## Persisting state (`/persist`)

`actor(machine, { initial?, slot?, ... })` and all adapters take a `Slot` (`{ load, save, clear? }`). `/persist` creates slots over Web Storage validated with any synchronous [Standard Schema](https://standardschema.dev) (Zod, Valibot, ArkType, or Effect Schema via `Schema.toStandardSchemaV1`):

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
- Restoring runs no handler or output, but `invoke`, `after`, and `run` start on subscribe. Carry an idempotency key on states whose work is non-idempotent.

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

`verify` explores every reachable state breadth first across sample `events`, sample `invokes` settlements, and `after` timers, and returns the shortest trace that breaks any invariant:

```ts
import { verify } from "@understudy-build/mini-fsm/verify"

const report = verify(paymentMachine, {
  events: [{ _tag: "pay", invoice: "inv-1" }, "cancel"],
  invokes: {
    paying: { done: ["paid", "challenged"] },
    confirming: { done: [{ _tag: "paid" }, { _tag: "redirect", url: "https://bank.example" }] },
  },
})
```

`invokes` is required (and typed per invoking state) when a machine declares `invoke`; `fail` defaults to `[new Error("fail")]`, and `done` defaults to `[undefined]` when `invoke.run` returns `Promise<void>`. `after` timers fire automatically (skipping states whose `after.ms` resolves to `undefined` or `Infinity`). Optional settings: `invariants` (per-state predicates), `transitions` (per-step predicates over `{ prev, trigger, step }`, checked on every attempted edge including `ignored`, `refused`, and back-edges), `from`, `depth` (`12`), `maxStates` (`10_000`), and `key` (canonical structural encoder handling `Set`, `Map`, `Error`, `Date`, `RegExp`, `bigint`, `toJSON()`, `NaN`/`±Infinity`, and sparse arrays, throwing `TypeError` on circular references).

| Report                                                 | Meaning                                                                           |
| ------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `{ _tag: "verified", states }`                         | search finished, every state tag was reached, none was stuck, all invariants held |
| `{ _tag: "incomplete", states, unreached, stuck }`     | invariants held, but some states were never reached or had no sample way out      |
| `{ _tag: "partial", states, reason, limit }`           | nothing broke, but `depth` or `maxStates` cut the search off                      |
| `{ _tag: "broken", invariant, initial, trace, step? }` | shortest list of `{ trigger, state }` breaking `invariant` (`step` on transition) |

## Execution order

- Step order: snapshot `waitFor` waiters -> stop replaced per-state activity, exited scoped `run`s, and cleared timers -> commit `state` -> `slot.save(state)` -> `onStep` -> listeners -> `onOutput(output, { subscribed })` -> `finally`: notify snapshotted `waitFor` waiters, then start pending per-state activity, scoped `run`s, and `after` timer (if subscribed).
- `ignored` calls `onStep`; `refused` calls `onStep` and `onOutput` and leaves active work alone (or stops a settled `invoke`/`after` without looping). Both still notify `waitFor` waiters and run `ensureStarted()` in `finally`.
- Re-entrant `send` calls (from `run`, listeners, `onStep`, or `onOutput`) queue until the current step finishes. Queued work from an aborted activity or cleared timer is dropped on dequeue.
- Errors thrown or rejected by `invoke.run` route to `invoke.fail`. Errors thrown by listeners, handlers, `onStep`, or `onOutput` during async settlement or `run`'s `send` are rethrown on a microtask.
- Activities and timers start on first subscribe and stop on last unsubscribe (except `invoke` with `abortOnUnsubscribe: false`, which finishes its current promise, commits, emits with `{ subscribed: false }`, settles `waitFor`, and stops without starting chained work). `actor.stop()` clears listeners, drops queued follow-ups, aborts all activities (including `abortOnUnsubscribe: false` and scoped `run`s), rejects pending `waitFor` promises with `ActorStopped`, and remains restartable on a later `subscribe`.

There is no context, nesting, or parallel states. All data lives on the state variant.

## API

| Export                                                             | Signature                                                                                                     |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `machine<{ state, event, output?, deps? }>()(def)`                 | `{ initial, graph, transition, can, done, fail, after, run }`                                                 |
| `actor(machine, options?)`                                         | `{ initial, get(), send(event), can(event, at?), subscribe(listener), waitFor(pred, opts?), stop() }`         |
| `matches(state, ...tags)`                                          | narrowing type guard `state is Variant<S, K>`                                                                 |
| `match(value, handlers)`                                           | exhaustive branch over any `Tagged` union, returning the union of arm results                                 |
| `Slot<State, Saved = State>`                                       | `{ load() => State \| undefined, save(state: Saved), clear?() }`                                              |
| `OutputMeta`                                                       | `{ readonly subscribed: boolean }` passed as the 2nd argument to `onOutput` handlers                          |
| `IllegalTransition`                                                | `Error` with `_tag`, `name`, `from`, `to`, `trigger`                                                          |
| `ActorStopped`                                                     | `Error` with `_tag: "ActorStopped"` rejecting pending `waitFor` promises on `actor.stop()`                    |
| `Variant`, `StateOf`, `EventOf`, `OutputOf`, `DepsOf`, `InvokesOf` | type helpers to narrow variants and extract unions and maps from a `Machine` or `Actor`                       |
| `/persist` `createPersister(target, options?)`                     | `(key, schema, { version? }) => PersistedSlot`; `target` is `"local"`, `"session"`, `Storage`, or `undefined` |
| `/verify` `verify(machine, options)`                               | `{ _tag: "verified" \| "incomplete" \| "partial" \| "broken", ... }`                                          |
| `/react` `useMachine` / `useActor`                                 | `[state, send, can, actor]` / `[state, send, can]`                                                            |
| `/vue` `useMachine` / `useActor`                                   | `[Readonly<ShallowRef<state>>, send, can, actor]` / `[Readonly<ShallowRef<state>>, send, can]`                |
| `/solid` `createMachine` / `createActor`                           | `[Accessor<state>, send, can, actor]` / `[Accessor<state>, send, can]`                                        |
| `/svelte` `createMachine` / `createActor`                          | `{ state, send, can, actor }` / `{ state, send, can }`                                                        |

Minified sizes: core 6.6 kB (2.8 kB gz), adapters 347 to 586 B (248 to 385 B gz), `/persist` 0.9 kB (0.5 kB gz), `/verify` 3.7 kB (1.6 kB gz). Zero runtime dependencies.

## Licence

MIT
