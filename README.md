<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="" src="docs/images/logo.svg" width="88">
  </picture>
  <br>
  mini-fsm
</h1>

A finite state machine over TypeScript tagged unions, in 15.3 kB minified (5.6 kB gzipped) with zero runtime dependencies. States, events, and optional outputs are plain objects with a `_tag`. Adapters for React, Vue, Solid 2, and Svelte 5 live at subpaths, alongside `/persist` (Standard Schema storage with migrations and TTL) and `/verify` (BFS safety and liveness model checker).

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

`machine<{ state, event, output?, deps? }>()` is curried so TypeScript infers the literal `graph`, scoped handlers, `always` tags, and each `invoke` result type while keeping `deps` out of pure transition handlers.

## Transitions, guards, `always`, and scoped `on`

Each state's `to` lists the other states it may move to (`[]` marks a final state). Same-tag updates are always allowed; returning `state` unchanged refuses the event.

Use top-level `on` to share one handler across a subset of states (`from: [...]` or `"*"`), or pass `(rule) => [rule(...), ...]` for ordered layers where the first matching rule applies. A state's own `on` overrides scoped handlers. Scoped handlers return:

- a target allowed by every state in `from`,
- a sound same-tag field patch (`{ filter }` without `_tag`) updating fields common to every variant in `from`, even when `from` is a non-clique DAG, or
- `undefined` to refuse.

```ts
on: {
  setFilter: {
    from: ["idle", "loading", "ready"],
    handle: (state, { filter }) => ({ filter, rev: state.rev + 1 }),
  },
  escape: (rule) => [
    rule({ from: ["help"], handle: (s) => ({ _tag: "picker", draft: s.draft }) }),
    rule({ from: ["picker", "editing"], handle: () => ({ _tag: "sheet" }) }),
  ],
}
```

Use per-state `always` for automatic eventless transitions (such as readiness joins). `always` runs atomically inside pure `transition`, `done`, `fail`, and `after` steps, collects `emit` outputs in order, validates `to` on each hop, and throws `StepLimitExceeded` on cycles:

```ts
preparing: {
  to: ["ready"],
  on: {
    grillReady: (s) => ({ ...s, grillDone: true }),
    removeDrink: (s) => ({ ...s, drinkDone: "none" }),
  },
  always: (s) =>
    s.grillDone && (s.drinkDone === true || s.drinkDone === "none")
      ? { _tag: "ready" }
      : undefined,
}
```

Compile-time checks fail the build when:

- `states` misses a tag from `state` or adds an unknown one
- `to` names an unknown tag or the state itself
- a state handler, `always`, `invoke.done`/`fail`, or `after.to` returns a tag outside `to`
- a scoped handler returns a tag forbidden by any state in `from`, patches a field missing from any state in `from`, or smuggles `_tag` through a patch
- `on` or `restart` names an unknown event, or `catch` is defined without `run`
- `machine.done(state, result)` passes a wrong result type for a narrowed invoking state
- `actor` or an adapter omits `deps` or `onOutput` when declared, or misses a key in an `onOutput` map

At construction time, `machine` throws if any per-state `restart` names an unhandled event or if a top-level `invoke` name collides with a state tag that also declares a per-state `invoke`. At runtime, untyped code that leaves `to` throws `IllegalTransition` (`from`, `to`, `trigger`).

### Pure steps, `can`, and `send`

`machine.transition(state, event)`, `machine.done(state, result)`, `machine.fail(state, error)`, `machine.after(state, name?)`, and `machine.step(state, trigger)` are pure and return a `Step`:

| Step                                  | Meaning                                                      |
| ------------------------------------- | ------------------------------------------------------------ |
| `{ _tag: "ignored" }`                 | no handler for the trigger in this state                     |
| `{ _tag: "refused", outputs }`        | guard returned `state` or `undefined`                        |
| `{ _tag: "stayed", state, outputs }`  | same tag, new object; unkeyed running effects keep going     |
| `{ _tag: "entered", state, outputs }` | new tag, or effect restarted via `restart`, `key`, or settle |

`can(state, event)` is `true` for `stayed` and `entered` and `false` for `ignored` and `refused`, discarding outputs. `actor.send(event)` returns the resulting `Step` when called at top level (`{ _tag: "queued" }` when called re-entrantly mid-step, `{ _tag: "ignored" }` once stopped), so DOM handlers can decide `preventDefault()` directly (`if (actor.send("escape")._tag !== "ignored") e.preventDefault()`). Events with no required fields beyond `_tag` accept bare tag strings everywhere (`send("cancel")`, `can("pay")`).

Use `matches(state, ...tags)` to narrow a union and `match(state, handlers)` for exhaustive branching:

```tsx
match(payment, {
  idle: () => <button onClick={() => send({ _tag: "pay", invoice })}>Pay</button>,
  paying: ({ invoice }) => <Spinner label={`Paying ${invoice}`} />,
  confirming: () => <Spinner label="Confirming" />,
  redirecting: () => <p>Redirecting...</p>,
})
```

`machine.graph` exposes the declared `to` map at runtime (`graph[state._tag].length === 0` identifies final states). Effect's `Schema.TaggedStruct` and `Data.TaggedEnum` produce `_tag` directly.

## Effects (`invoke`, `run`, `after`) and outputs (`emit`)

Side effects split into four independent channels that coexist freely on the same state and never cross-cancel each other on same-tag updates:

- **`invoke`** (single-shot async work): runs `run(state, { deps?, signal })` and routes settlement through `done` or `fail` while `signal` is live. Supports `when`, `key`, and `restart` both per-state and as top-level named entries (`invoke: { [name]: (task) => task({ from, ... }) }`). Add `items` + `key` on a top-level `invoke` to reconcile dynamic keyed concurrent tasks from state.
- **`after`** (declarative timers): supports relative `ms` (`undefined`/`Infinity` skips; `< 0` or `NaN` throws `RangeError`; delays > 24.8 days chunk cleanly) and absolute `at` timestamps compared against `clock.now()` (overdue deadlines clamp to `0` instead of throwing). Changing a dynamic `ms` or `at` value on a same-tag step reschedules automatically; `key` resets on equal delays (debouncing). Works per-state and as top-level named entries (`after: { [name]: { from, ms | at, to, key?, when?, restart? } }` or `(each) => each({ from, items, key, ms | at, to })`).
- **`run`** (ongoing multi-event activities): receives `{ deps?, send, signal }` and pairs with optional `catch`. Per-state `run` accepts a function `(state, scope) => ...` or `{ start, when?, key?, restart?, catch? }`. Top-level `run: { [name]: ... }` accepts `{ from, start, when?, key?, restart?, catch? }` or `(each) => each({ from, items, key, start, catch? })`. Multiple exiting activities abort in **reverse declaration order** (LIFO) with per-controller fault isolation.
- **`emit`** (one-shot transition outputs): handlers queue typed outputs into `step.outputs`; actors dispatch each output once per step through `onOutput` (exhaustive `{ [tag]: handler }` map or single `(output, meta) => void`). `meta: { subscribed: boolean }` reports whether a subscriber is attached. Outputs never replay on restore, subscribe, `can`, or `verify`.

### Concurrent fan-out, `detached` workflows, and headless actors

Top-level `invoke`, `run`, and `after` let one machine coordinate concurrent requests, parallel per-entity queues, and independent deadlines while keeping all state on the tagged union:

```ts
const itineraryMachine = machine<{
  state: Itinerary
  event: ItineraryEvent
  deps: BookingDeps
}>()({
  initial: { _tag: "idle" },
  invoke: {
    train: (task) =>
      task({
        from: ["booking"],
        when: (s) => s.train._tag === "pending",
        run: (_, { deps, signal }) => deps.book("train", signal),
        done: (_, ref) => ({ train: { _tag: "confirmed", ref } }),
        fail: () => ({ train: { _tag: "failed" } }),
      }),
    hotel: (task) =>
      task({
        from: ["booking"],
        when: (s) => s.hotel._tag === "pending",
        run: (_, { deps, signal }) => deps.book("hotel", signal),
        done: (_, ref) => ({ hotel: { _tag: "confirmed", ref } }),
        fail: () => ({ hotel: { _tag: "failed" } }),
      }),
    cancelRefs: (task) =>
      task({
        from: ["cancelling"],
        items: (s) => s.toCancel,
        key: (ref) => ref,
        run: (ref, _s, { deps, signal }) => deps.cancelRef(ref, signal),
        done: (s, _, ref) => ({ toCancel: s.toCancel.filter((r) => r !== ref) }),
        fail: (s, _, ref) => ({ toCancel: s.toCancel.filter((r) => r !== ref) }),
      }),
  },
  states: {
    idle: { to: ["booking"], on: { book: () => initialBooking } },
    booking: {
      to: ["confirmed", "cancelling"],
      on: { cancel: (s) => ({ _tag: "cancelling", toCancel: confirmedRefs(s) }) },
      always: (s) => resolveBooking(s),
    },
    cancelling: {
      to: ["cancelled"],
      detached: true,
      always: (s) => (s.toCancel.length === 0 ? { _tag: "cancelled" } : undefined),
    },
    confirmed: { to: [] },
    cancelled: { to: [] },
  },
})
```

- **`detached: true`** on a state keeps its `invoke`, `run`, `after`, and matching scoped effects alive after the last subscriber unmounts, and starts chained `detached: true` states until reaching a non-detached state or calling `actor.stop()`. Before first activation (such as during SSR), detached states remain inert.
- **Headless / supervised actors**: pass `{ start: true }` (or call `actor.start()`, returning a release handle) to run effects without a UI subscriber, `{ signal }` to stop automatically when a parent `AbortSignal` aborts (child actor supervision), `{ clock }` to inject virtual time for `after` (`ms` and `at`), and `{ onError }` to handle async listener, output, or post-abort cleanup errors instead of microtask throws.

### Awaiting steps with `waitFor`

`actor.waitFor(predicate, { signal? })` resolves with the first subsequent `StepRecord` (`{ prev, trigger, step }`) matching `predicate` (or a type guard narrowing the record). Calling `actor.stop()` permanently halts the actor and rejects pending and future `waitFor` promises with `ActorStopped`.

```ts
const settled = running.waitFor((r) => r.step._tag === "entered" && r.step.state._tag === "saved", {
  signal,
})
running.send("save")
const record = await settled
```

Register `waitFor` before `send` so follow-up steps in the same synchronous drain are not missed, and check `running.get()` first when waiting on a state that may already hold.

### Debounced auto-save queue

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
      detached: true,
      on: { edit: (s, { draft }) => ({ ...s, queued: draft }) },
      invoke: (task) =>
        task({
          run: ({ current }, { deps, signal }) => deps.save(current, signal),
          key: (s) => s.current,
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

Every adapter exports a local binding (`useMachine` / `createMachine`, exposing the underlying `actor` as the 4th tuple slot in React/Vue/Solid or `.actor` in Svelte) and a shared actor binding (`useActor` / `createActor`). `deps` accepts either an object or a `() => deps` getter.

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

`fsm`, `initial` (including lazy `() => State`), `slot`, `clock`, `start`, and `signal` are read once on mount. Each step, `deps`, `onOutput`, `onStep`, and `onError` reads the latest render's values without `useCallback` or `useMemo`. Share an actor across components with `useActor(sharedActor)`.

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

`state` is a `Readonly<ShallowRef<State>>` and `can` tracks `state.value`. Inside a component, activities start on mount; inside an `effectScope` outside a component (such as a Pinia store), subscription starts immediately and cleans up on `onScopeDispose`.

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
import { clear, createPersister, skip } from "@understudy-build/mini-fsm/persist"
import { z } from "zod"

const CartSchema = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("cart"), items: z.array(z.string()) }),
  z.object({ _tag: z.literal("paying"), items: z.array(z.string()), attempt: z.string() }),
])

const persist = createPersister("local", {
  onDiscard: (key, reason) => console.warn(`Dropped ${key}: ${reason._tag}`),
})

const cartSlot = persist("cart", CartSchema, {
  version: 2,
  migrate: (saved, found) => (found === 1 ? migrateV1(saved) : undefined),
  encode: (state: Cart) =>
    state._tag === "paid" ? clear : state._tag === "syncing" ? skip : state,
  ttl: 48 * 60 * 60 * 1_000,
})
export const cart = actor(cartMachine, { slot: cartSlot, onOutput })
```

Key rules:

- `"local"` and `"session"` return `undefined` during SSR (safe on Node 25) and catch `SecurityError` in restricted iframes. You can also pass any `{ getItem, setItem, removeItem }` storage or `undefined`.
- `save` validates and writes `result.value` (preserving schema stripping and projections). Without `encode`, moving to a state outside `schema` removes the key without firing `onDiscard`. With `encode`, return `skip` to leave the last checkpoint intact across transient states or `clear` to remove the key on terminal states.
- `migrate(saved, foundVersion)` upgrades older persisted envelopes before running `schema`. Version mismatches without a migration never delete the stored key, keeping rolling deploys safe.
- `ttl` (with optional `now` clock) stamps `savedAt` and removes expired entries on load, reporting `{ _tag: "expired", savedAt }`.
- `onDiscard` fires with `{ _tag: "load" | "json" | "save", error }`, `{ _tag: "version", found }`, `{ _tag: "expired", savedAt }`, or `{ _tag: "invalid", issues }`. `onSaveError` defaults to `"remove"` (pass `"keep"` to preserve the last durable checkpoint on transient write errors). Pass `removeCorrupt: true` to delete corrupt JSON or invalid records on load.
- Restoring runs no handler or output; `invoke`, `after`, and `run` start on subscribe or `start()`. Carry an idempotency key on states whose work is non-idempotent.

### Server rendering

| Adapter | SSR and hydration behavior                                                                     |
| ------- | ---------------------------------------------------------------------------------------------- |
| React   | `getServerSnapshot` renders `actor.initial`, then client switches to the loaded state          |
| Vue     | `slot` and `start` are skipped on SSR; hydration renders `actor.initial`, then syncs on mount  |
| Solid   | `slot` and `start` are skipped on SSR; hydration renders `actor.initial`, then syncs on settle |
| Svelte  | renders the slot's state on both sides; with `"local"`/`"session"` on SSR, patches in place    |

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

`verify` explores every reachable state breadth first across sample `events`, per-state/scoped/keyed `invokes` settlements, `after` timers (`ms` and `at`), and `always` chains, returning the shortest counterexample trace that breaks any safety or liveness property:

```ts
import { verify } from "@understudy-build/mini-fsm/verify"

const report = verify(paymentMachine, {
  events: [{ _tag: "pay", invoice: "inv-1" }, "cancel"],
  invokes: {
    paying: { done: ["paid", "challenged"] },
    confirming: (state) => ({
      done: [{ _tag: "paid" }, { _tag: "redirect", url: `https://bank.example/${state.invoice}` }],
    }),
  },
  invariants: {
    "invoice non-empty": (s) => !("invoice" in s) || s.invoice.length > 0,
  },
  eventually: {
    "always returns to idle": (s) => s._tag === "idle",
  },
})
```

- `invokes` is required (and typed per invoking state or top-level invoke name) when a machine declares `invoke`. Each entry accepts either a static `{ done, fail? }` object or a state-dependent `(state, item?) => { done, fail? }` callback. `fail` defaults to `[new Error("fail")]`, and `done` defaults to `[undefined]` for `Promise<void>`.
- `invariants` checks safety over states (`AG P`), `transitions` checks safety over every attempted step (including `ignored`, `refused`, and back-edges), and `eventually` checks liveness (`AG EF P`: from every reachable state there exists a path to a matching state, catching deadlocks, livelocks, and oscillations in O(V + E)).
- `stuck` uses O(V + E) tag-escape reachability: a non-final state is reported stuck when no explored path can leave its `_tag`, catching trapped error states even when benign same-tag events exist.
- Runtime errors during exploration (`IllegalTransition`, `StepLimitExceeded`, `RangeError`) report `{ _tag: "broken", ..., error }` instead of throwing.
- Optional settings: `from`, `depth` (`12`), `maxStates` (`10_000`), and `key` (canonical structural encoder handling `Set`, `Map`, `Error`, `Date`, `RegExp`, `bigint`, `toJSON()`, `NaN`/`±Infinity`, and sparse arrays, throwing `TypeError` on circular references).

| Report                                                         | Meaning                                                                             |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `{ _tag: "verified", states }`                                 | search finished, every state tag reached, none stuck, all safety and liveness held  |
| `{ _tag: "incomplete", states, unreached, stuck }`             | properties held, but some state tags were never reached or trapped inside their tag |
| `{ _tag: "partial", states, reason, limit }`                   | nothing broke, but `depth` or `maxStates` cut the search off                        |
| `{ _tag: "broken", invariant, initial, trace, step?, error? }` | shortest list of `{ trigger, state }` breaking `invariant`                          |

## Execution order

- Step order: snapshot `waitFor` waiters -> evaluate pure step + `always` chain -> pre-validate teardown and active `after` schedules -> clear replaced timers and abort replaced activities in reverse order (fault-isolated) -> commit `state` -> `slot.save(state)` -> `onStep` -> snapshotted live `listeners` -> `onOutput(output, { subscribed })` -> notify snapshotted `waitFor` waiters.
- Synchronous re-entrant `send` calls (from listeners, `onStep`, `onOutput`, or `run`) drain in FIFO order before `ensureStarted()` launches effects for intermediate states, capped at 1,000 synchronous steps (`StepLimitExceeded`). Queued work from an aborted activity or cleared timer drops on dequeue.
- Listener, output, save, and abort-callback exceptions are isolated per handler so sibling listeners, remaining outputs, and teardown finalizers still execute; collected errors surface after the step (or route to `onError` / microtask during async triggers). Non-`AbortError` failures thrown after abort in `run` also route to `onError`.
- Refused `invoke` and `after` settlements stay parked across idle unsubscribe/resubscribe until exited, key-changed, schedule-changed, restarted, or stopped.
- `actor.stop()` is terminal: it marks `stopped = true`, halts any in-progress listener/output delivery, drops queued follow-ups, aborts all running effects in reverse order (including `detached: true` states), rejects pending and future `waitFor` promises with `ActorStopped`, and ignores subsequent `send()` calls.

All state data lives on the tagged union. There is no separate untyped context bag.

## API

| Export                                                             | Signature                                                                                                               |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `machine<{ state, event, output?, deps? }>()(def)`                 | `{ initial, graph, transition, can, done, fail, after, step, run }`                                                     |
| `actor(machine, options?)`                                         | `{ initial, stopped, get(), send(event), can(event, at?), start(), subscribe(listener), waitFor(pred, opts?), stop() }` |
| `matches(state, ...tags)`                                          | narrowing type guard `state is Variant<S, K>`                                                                           |
| `match(value, handlers)`                                           | exhaustive branch over any `Tagged` union, returning the union of arm results                                           |
| `Clock`                                                            | `{ now(), setTimeout(cb, ms), clearTimeout(handle) }` injectable clock for `actor`                                      |
| `Slot<State, Saved = State>`                                       | `{ load() => State \| undefined, save(state: Saved), clear?() }`                                                        |
| `OutputMeta`                                                       | `{ readonly subscribed: boolean }` passed as the 2nd argument to `onOutput` handlers                                    |
| `IllegalTransition`                                                | `Error` with `_tag`, `name`, `from`, `to`, `trigger`                                                                    |
| `ActorStopped`                                                     | `Error` with `_tag: "ActorStopped"` rejecting `waitFor` on `actor.stop()`                                               |
| `StepLimitExceeded`                                                | `Error` with `_tag: "StepLimitExceeded"`, `limit`, `kind` (`"always" \| "drain"`)                                       |
| `Variant`, `StateOf`, `EventOf`, `OutputOf`, `DepsOf`, `InvokesOf` | type helpers to narrow variants and extract unions and invoke maps from a `Machine` or `Actor`                          |
| `/persist` `createPersister(target, options?)`, `skip`, `clear`    | `(key, schema, { version?, migrate?, encode?, ttl?, now?, onSaveError?, removeCorrupt? }) => PersistedSlot`             |
| `/verify` `verify(machine, options)`                               | `{ _tag: "verified" \| "incomplete" \| "partial" \| "broken", ... }`                                                    |
| `/react` `useMachine` / `useActor`                                 | `[state, send, can, actor]` / `[state, send, can]`                                                                      |
| `/vue` `useMachine` / `useActor`                                   | `[Readonly<ShallowRef<state>>, send, can, actor]` / `[Readonly<ShallowRef<state>>, send, can]`                          |
| `/solid` `createMachine` / `createActor`                           | `[Accessor<state>, send, can, actor]` / `[Accessor<state>, send, can]`                                                  |
| `/svelte` `createMachine` / `createActor`                          | `{ state, send, can, actor }` / `{ state, send, can }`                                                                  |

Minified sizes: core 15.3 kB (5.6 kB gz), adapters 347 to 735 B (251 to 439 B gz), `/persist` 1.5 kB (0.8 kB gz), `/verify` 6.6 kB (2.4 kB gz). Zero runtime dependencies.

## Licence

MIT
