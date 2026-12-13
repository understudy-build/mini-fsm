<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="" src="docs/images/logo.svg" width="88">
  </picture>
  <br>
  mini-fsm
</h1>

mini-fsm runs finite state machines over TypeScript tagged unions. A pure transition returns the next state and any outputs. An actor runs requests, timers and subscriptions for as long as their owner exists. The core has zero runtime dependencies.

[Payment](#payment) · [Parallel work](#parallel-work) · [Frameworks](#frameworks) · [Persistence](#persisting-state-persist) · [Verification](#verifying-verify) · [Corpus replays](docs/corpus.md) · [Upgrading](#upgrading-from-09)

## Quick start

```sh
pnpm add @understudy-build/mini-fsm
```

Give each notice five seconds on screen. Dismissing one cancels its own timer. The others keep their deadlines.

```ts
import { actor, machine } from "@understudy-build/mini-fsm"
import { manualClock } from "@understudy-build/mini-fsm/verify"

const notices = machine<{
  state: { _tag: "open"; ids: readonly string[] }
  event: { _tag: "show"; id: string } | { _tag: "dismiss"; id: string }
}>()({
  initial: { _tag: "open", ids: [] },
  states: {
    open: {
      to: [],
      on: {
        show: (s, { id }) => (s.ids.includes(id) ? s : { ...s, ids: [...s.ids, id] }),
        dismiss: (s, { id }) =>
          s.ids.includes(id) ? { ...s, ids: s.ids.filter((key) => key !== id) } : s,
      },
    },
  },
  work: ({ ids }, { after }) => {
    for (const id of ids) after(id, { ms: 5_000, event: { _tag: "dismiss", id } })
  },
})

const clock = manualClock()
const feed = actor(notices, { clock }).start()
feed.send({ _tag: "show", id: "A" })
clock.advance(2_000)
feed.send({ _tag: "show", id: "B" })
clock.advance(3_000)
console.log(feed.get().ids) // ["B"]
feed.stop()
```

Omit `clock` for real time. The first subscription starts work. The last unsubscribe normally cancels it. Set `detached: true` on a state to finish work after unmount, or call `actor(machine).start()` to run independently of views. Calling `stop()` ends that actor permanently.

## Payment

The payment machine shares cancellation across two states. Each request owns its success and failure handlers. A redirect is a one-shot output.

```ts
import { actor, machine, matches, type OutputHandler } from "@understudy-build/mini-fsm"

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

export const startPayment = (deps: PaymentDeps, onOutput: OutputHandler<PaymentOutput>) =>
  actor(paymentMachine, { deps, onOutput }).start()
```

Supply your services and a handler for every output. Calling `payment.send("cancel")` aborts the current request. A late reply cannot confirm another invoice, even if the actor has already returned to `paying`. A server may still have processed the payment. Use an idempotency key for retried writes.

```ts
const payment = startPayment(
  { pay, confirm },
  {
    redirect: ({ url }) => window.location.assign(url),
    payFailed: ({ error }) => showError(error),
  },
)
payment.send({ _tag: "pay", invoice: "inv-42" })
```

TypeScript infers the result of a known state and event from the handler. For example, `step.state.invoice` below needs no cast or extra switch. A guarded handler still requires the caller to handle refusal. A dynamic state or event preserves all possible outcomes.

```ts
const step = paymentMachine.transition({ _tag: "idle" }, { _tag: "pay", invoice: "inv-42" })
const invoice: string = step.state.invoice // step._tag is "entered"
```

## Transitions, guards, and scoped `on`

Each state's `to` lists the other states it may move to: a single tag (`to: "paying"`), a list (`to: ["idle", "confirming"]`), or omitted (`paid: {}`, equivalent to `to: []`) for a final state. Same-tag updates are always allowed.

Return `undefined` (a bare `return`) from any handler (`states.*.on`, scoped `on.handle`, `after.to`, `invoke.done`, `invoke.fail`) to refuse the transition. Returning `state` itself is an accepted same-tag step (`stayed`, or `entered` when matched by `resetOn`), avoiding reference-equality ambiguity.

Use top-level `on` to share one handler across a subset of states without duplicating it or reaching for `Variant` casts:

```ts
on: {
  cancel: {
    from: ["paying", "confirming"],
    handle: (state) => {
      if (state.invoice === "locked") return
      return "idle"
    },
  },
}
```

A state's own `on` overrides a scoped handler for the same event. `handle` receives `state` narrowed to `from` (or `from: "*"` for machine-wide events), accepts a bare tag string or function, returns `undefined` to refuse, and checks target tags against every state in `from`.

### Bare-tag shorthand

Variants with no required fields beyond `_tag` (including optional-only payloads) accept bare tag strings everywhere:

- Events: `send("cancel")`, `can("retry")`, `transition(state, "cancel")`, `effect.catch: () => "fail"`
- States: `initial: "idle"`, `actor(m, { initial: "idle" })`, static targets (`cancel: "idle"`, `to: "idle"`, `done: "saved"`, `fail: "idle"`), and handler returns (`() => "idle"`)
- Outputs: `emit("saved")`

Variants with required fields always require an explicit object (`{ _tag, ... }`).

Compile-time checks fail the build when:

- `states` misses a tag from `state` or adds an unknown one
- `to` names an unknown tag or the state itself
- a state handler, `invoke.done`/`fail`, or `after.to` returns or targets a tag outside `to`
- a scoped `on` handler targets a tag forbidden by any state in `from`, or a top-level scoped `effect` names an unknown state tag
- `on` or `resetOn` names an unknown event
- per-state `invoke` is combined with per-state `effect`, or `invoke.run` does not return a `Promise`
- `machine.done(state, result)` passes a wrong result type for a narrowed invoking state
- `actor` or an adapter omits `deps` or `onOutput` when declared, or misses a key in an `onOutput` map

At construction time, `machine` throws if an explicit `resetOn` event is not handled by that state. At runtime, untyped code that returns a tag outside `to` throws `IllegalTransition` (`from`, `to`, `trigger`).

At construction, `machine` checks `initial`, `to`, `from` and every named `resetOn` event. An undeclared destination at runtime throws `IllegalTransition`.

### Pure steps and `can`

`machine.transition(state, event)`, `machine.done(state, result)`, `machine.fail(state, error)`, and `machine.after(state)` are pure and return a `Step`:

| Step                                  | Meaning                                                           |
| ------------------------------------- | ----------------------------------------------------------------- |
| `{ _tag: "ignored" }`                 | no handler for the trigger in this state                          |
| `{ _tag: "refused", outputs }`        | handler returned `undefined` (even for a `resetOn` / `key` event) |
| `{ _tag: "stayed", state, outputs }`  | same tag; running activity/timer keeps going                      |
| `{ _tag: "entered", state, outputs }` | new tag, or activity/timer restarted via `resetOn` / `key`        |

`can(state, event)` is `true` for `stayed` and `entered`, and `false` for `ignored` and `refused`. It discards outputs, so UI controls can derive `disabled` directly from machine rules.

Use `matches(state, ...tags)` as a narrowing type guard and `match(state, handlers)` for exhaustive branching returning the union of all arm results:

```tsx
match(payment, {
  idle: () => <button onClick={() => send({ _tag: "pay", invoice })}>Pay</button>,
  paying: ({ invoice }) => <Spinner label={`Paying ${invoice}`} />,
  confirming: () => <Spinner label="Confirming" />,
  redirecting: () => <p>Redirecting...</p>,
})
```

`machine.graph` exposes the normalized `to` map at runtime (`readonly []` for final states, so `graph[state._tag].length === 0` identifies final states). Effect's `Schema.TaggedStruct` and `Data.TaggedEnum` produce `_tag` directly.

## Parallel work

Use `work` when the number of active resources changes, when a deadline spans several screens, or when several requests can finish independently. Describe the complete set from the snapshot. The actor starts new keys, keeps existing ones and aborts keys that disappear. A stream removed and re-added with the same key gets a new signal and sender. The old sender cannot change the replacement, even if its event was already queued.

The [outbox](tests/corpus/outbox.ts) assigns an undo timer to each held reply. It starts only the first outstanding request in each conversation. When a request settles, a handler removes that message from the queue, which makes the next one eligible. Other conversations proceed independently.

```ts
work: ({ held, posts }, { after, task }) => {
  for (const { id } of held) {
    after(`hold:${id}`, { ms: 5_000, event: { _tag: "expire", id } })
  }
  const busy = new Set<string>()
  for (const message of posts) {
    const { id, draft } = message
    if (busy.has(draft.conversation)) continue
    busy.add(draft.conversation)
    task(id, {
      run: ({ deps, signal }) => deps.post(message, signal),
      done: () => ({ _tag: "settle", id, result: { _tag: "sent" } }),
      fail: (error) => ({ _tag: "settle", id, result: { _tag: "failed", error } }),
    })
  }
}
```

| Declaration inside `work`                          | Lifetime                                                                                                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run(key, ({ send, signal, deps, clock }) => ...)` | A stream, observer or [child actor](tests/corpus/ownership.test.ts). Return an optional cleanup function or a promise of one. Returning `child.start().stop` ties the child to this key. |
| `task(key, { run, done, fail })`                   | One promise. The mappers turn success or failure into an event. The actor drops stale outcomes before mapping.                                                                           |
| `after(key, { ms, event })`                        | Fire once after a relative delay. A fresh activation starts the full delay again.                                                                                                        |
| `after(key, { at, event })`                        | Fire once at an absolute time in the clock’s milliseconds. Store the deadline in state to preserve it on reload. Overdue alarms run on the next timer turn.                              |

Keep time values within the safe numeric range for milliseconds. Keep `work` synchronous and pure. Put effects inside the callbacks. Keys are strings or finite numbers, unique across the whole plan. The actor checks the plan before replacing live resources. Changing the kind of work or the timer’s delay or deadline replaces it. An unchanged timer uses the latest event payload. A retained request or stream keeps its original closure. Include a revision in the key when a new attempt should supersede the old one. A completed key stays dormant until it leaves the plan or the actor reactivates.

Removal aborts the signal and calls cleanup, including cleanups that arrive after cancellation. The actor starts replacements without waiting for asynchronous cleanup. Model an explicit releasing state for exclusive resources. The actor runs every cleanup even if one throws. Synchronous cleanup errors reach the caller. Rejected cleanup promises and unexpected background failures go to `onError`.

Declare worker messages such as `expire` and `settle` under `internal` in `machine<{ state, event, internal, output?, deps? }>()`. Public and internal event tags must be disjoint. Use `event: never` for a fully autonomous worker. Actor and adapter `send` and `can` only accept public events. Pure transitions, work, logs and verification see both unions. `EventOf<typeof running>` and `EventOf<typeof machineDefinition>` reflect that distinction. This is a TypeScript boundary. Decode wire input before dispatch.

## State activities and outputs

For a single request tied to one state, `invoke` usually needs fewer types than `task` because its outcomes go straight to handlers. State activities can coexist with keyed work.

- `invoke` runs one request. Supply `run(state, { deps?, signal })`, `done` and `fail`. A successful or failed settlement uses the latest state. Returning the same tag starts another request. Returning `undefined` refuses the step.
- `after` schedules a transition with `{ ms, to }`. A delay can depend on the snapshot. `undefined` or `Infinity` disables the timer. A negative or invalid delay throws `RangeError`. The clock splits long delays into chunks.
- `effect` starts a stream or observer. Supply a function `(state, { deps?, send, signal }) => void | Promise<void>` or `{ start, catch?, key?, resetOn? }`. Choose one of `effect` and `invoke` per state. A top-level `effect: { [name]: { from, start, catch?, key? } }` can span states. It stays active within `from` until its key changes.
- Each state timer, effect or invoke can set its own `key` or `resetOn`. A changed key (compared with `Object.is`) or an accepted same-tag event matching `resetOn` restarts just that resource. Use one tag, a tag array, or `"*"` for all events.
- `emit` queues one-shot outputs. The actor dispatches them through `onOutput` in order. Check `meta.subscribed` to suppress UI notifications after unmount. Outputs never replay on restore, subscribe, `can`, or `verify`.
- `detached: true` belongs on the state. Once active, the actor keeps its timers, invokes, effects and keyed work alive after the last unsubscribe. It can start more work in that state and continue through other detached states. Entering an ordinary state with no subscribers or pin tears down the effects. Sending an event to an idle actor changes state without activating work. A later subscription or `start()` activates it again.

### Awaiting states and steps (`waitFor` and `waitForStep`)

`actor.waitFor(matcher, { signal? })` handles the common state-matching case: pass a state tag (`waitFor("saved")`), array of tags (`waitFor(["saved", "failed"])`), or state predicate (`waitFor((s) => ...)`). It checks `actor.get()` immediately first (unless `signal` is already aborted) and resolves with the narrowed state `Variant<S, K>`.

```ts
running.send("save")
const settled = await running.waitFor(["saved", "failed"], { signal })
```

For lower-level step inspection (including `ignored`, `refused`, `trigger`, and `outputs`), use `actor.waitForStep(predicate, { signal? })`, which resolves with the first subsequent `StepRecord` (`{ prev, trigger, step }`). Register `waitForStep` **before** calling `send` so follow-up steps produced inside the same synchronous drain are not missed.

Neither method subscribes or starts work. `waitFor` restores a deferred slot before checking the state. Pass an `AbortSignal` to cancel a wait. Stopping an actor rejects pending and future waits with `ActorStopped`, even when the current snapshot matches.

### Debounced auto-save queue

Each edit resets the debounce timer. While a save runs, later edits replace the queued draft. A detached `saving` state lets the active and queued saves finish after the editor unmounts.

```ts
type AutoSave =
  | { readonly _tag: "idle" }
  | { readonly _tag: "editing"; readonly draft: string }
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
      on: { edit: (_, { draft }) => ({ _tag: "editing", draft }) },
    },
    editing: {
      to: ["saving"],
      on: { edit: (_, { draft }) => ({ _tag: "editing", draft }) },
      after: {
        ms: 1_500,
        resetOn: "edit",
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
          done: (s) =>
            s.queued !== undefined ? { _tag: "saving", current: s.queued } : { _tag: "idle" },
          fail: (s) => ({ _tag: "failed", draft: s.queued ?? s.current }),
        }),
    },
    failed: {
      to: ["saving", "editing"],
      on: {
        retry: (s) => ({ _tag: "saving", current: s.draft }),
        edit: (_, { draft }) => ({ _tag: "editing", draft }),
      },
    },
  },
})
```

## Frameworks

Every adapter exports a local binding (`useMachine` / `createMachine`, returning `{ state, send, can, actor }`) and a shared actor binding (`useActor` / `createActor`, returning `{ state, send, can }` or `{ state, send }` when given a `select` function to subscribe only to a derived slice compared with `Object.is`). `deps` accepts either an object or a `() => deps` getter (useful in setup-once frameworks when dependencies come from reactive props).

### React

```tsx
import { useActor, useMachine } from "@understudy-build/mini-fsm/react"

const PaymentView = () => {
  const {
    state: payment,
    send,
    can,
  } = useMachine(paymentMachine, {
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

`fsm`, `initial` (which accepts a state, bare tag, or lazy `() => State` initializer), and `slot` are read once on mount like `useState`. Each step, `onError`, `deps`, `onOutput`, and `onStep` reads the latest render's values, so inline handlers and dependencies stay fresh without `useCallback` or `useMemo`. `send` is permanently stable and `can` is memoized per rendered state snapshot. Share an actor across components with `useActor(shared)` or narrow updates with `useActor(shared, (s) => s._tag)`.

### Vue

```vue
<script setup lang="ts">
import { useActor, useMachine } from "@understudy-build/mini-fsm/vue"

const { state, send, can } = useMachine(paymentMachine, {
  deps: () => ({ pay: props.pay, confirm: props.confirm }),
  onOutput: { redirect, payFailed },
})
</script>
```

`state` is a `Readonly<ShallowRef<State>>` and `can` tracks `state.value`. Inside a component, activities start on mount; inside an `effectScope` outside a component (such as a Pinia store), subscription starts immediately and cleans up on `onScopeDispose`. Use `useActor(shared)` or `useActor(shared, (s) => s._tag)` for shared actors.

### Solid

```tsx
import { createActor, createMachine } from "@understudy-build/mini-fsm/solid"

const { state, send, can } = createMachine(paymentMachine, { deps, onOutput })
```

Requires Solid 2 and `@solidjs/web`. `state()` is an accessor, `can(event)` tracks it, and activities start on `onSettled`. Use `createActor(shared)` or `createActor(shared, (s) => s._tag)` for shared actors.

### Svelte

```svelte
<script lang="ts">
  import { createMachine } from "@understudy-build/mini-fsm/svelte"

  const payment = createMachine(paymentMachine, { deps, onOutput })
</script>

<button onclick={() => payment.send({ _tag: "pay", invoice: "inv-42" })}>Pay</button>
```

Requires Svelte 5.7. Read `payment.state` on the object (destructuring breaks reactivity). Activities stay active while a template or `$effect` reads `state` or calls `can`. Use `createActor(shared)` or `createActor(shared, (s) => s._tag)` with runes, or `actor(paymentMachine, ...)` and `$payment` with Svelte stores.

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

type Checkout = z.output<typeof CartSchema> | { _tag: "paid" }
const cartSlot = persist("cart", {
  schema: CartSchema,
  version: 1,
  encode: (state: Checkout) => {
    if (state._tag === "paying") return skip
    if (state._tag === "paid") return clear
    return state
  },
})
export const cart = actor(cartMachine, { slot: cartSlot, onOutput })
```

Key rules:

- `"local"` and `"session"` return `undefined` during SSR (safe on Node 25) and catch `SecurityError` in restricted iframes. You can also pass any `{ getItem, setItem, removeItem }` storage or `undefined`.
- `encode` chooses what to save. Here `skip` keeps the last cart while payment is in flight. `clear` removes it after confirmation. The schema checks any projected snapshot. If it rejects the projection, the slot reports `invalid` and keeps the previous checkpoint.
- Without `encode`, each state passes directly through the schema. A state outside the schema removes the checkpoint without firing `onDiscard`.
- If `encode` or the schema throws during a save, the slot reports `save` once and keeps the previous checkpoint. The actor keeps its new state.
- Use a separate slot per writer. On each save or automatic removal, the slot compares the stored bytes to what it last loaded or saved. If another writer changed the key, `onDiscard` receives `{ _tag: "conflict" }` and the actor continues in memory. Web Storage cannot make the comparison and write atomic.
- On restore, `load`, `json` and `invalid` discards fall back to the initial state. A failed storage comparison or write reports `save` once. The slot tries to remove an obsolete checkpoint after a serialization or write failure if its bytes still match. An explicit `slot.clear()` bypasses conflict checks and is best effort.
- The current schema’s output must survive a JSON round trip and decode again. Only decoded fields are saved. Async schemas are unsupported. Restore dispatches no outputs. Work starts on subscription or `start()`.

### Upgrading snapshots

Map each supported older version directly into the current format. The current schema checks the migration result. Loading never writes. The next committed step saves the new version.

```ts
const paused = z.object({ _tag: z.literal("paused"), position: z.int().nonnegative() })
const position = persist("position", {
  version: 2,
  schema: paused,
  migrate: {
    1: paused.transform((s) => ({ ...s, position: s.position * 1_000 })),
  },
})
```

An unsupported version or failed migration reports `version` or `migration` and throws `IncompatibleSnapshot` from `/persist` before an actor can start from the wrong state. Inspect `error.key`, `error.version` and `error.reason`. Leave the checkpoint intact until a compatible release or an explicit reset.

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

These rules apply to actors created by the adapters. A shared `actor(...)` reads its slot at creation. React and Svelte also restore before an explicit `start()`, `send()` or `waitFor()` that precedes the first subscription. A wait alone still starts no work.

| Adapter | SSR and hydration behavior                                                                            |
| ------- | ----------------------------------------------------------------------------------------------------- |
| React   | Renders `actor.initial` on the server and during hydration. Restores the slot on client subscription. |
| Vue     | `slot` is skipped on SSR; hydration renders `actor.initial`, then syncs on mount                      |
| Solid   | `slot` is skipped on SSR; hydration renders `actor.initial`, then syncs on settle                     |
| Svelte  | Skips the slot during SSR. The first reactive subscription restores the saved state.                  |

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
  eventually: {
    "can finish checkout": (s) => s._tag === "idle" || s._tag === "redirecting",
  },
  invokes: {
    paying: { done: ["paid", "challenged"] },
    confirming: { done: [{ _tag: "paid" }, { _tag: "redirect", url: "https://bank.example" }] },
  },
})
```

`invokes` requires result samples for each invoking state. A void result defaults to `[undefined]` and failures default to `[new Error("fail")]`. The verifier tries enabled state timers and all alarms returned by `machine.alarms(state)`. Supply `events` for public actions and any internal messages that a stream or keyed task can produce. No request or timer actually runs.

Use `invariants` to check snapshots and `transitions` to inspect every attempted step, including refusals, ignored inputs and previously visited states. `from` overrides the initial state. Defaults are `depth: 12` and `maxStates: 10_000`. The search stores a parent pointer per discovered state and builds a trace only when a property fails.

Each `eventually` predicate asks whether **every reachable state has at least one path to the goal** (AG EF). A retry loop passes if an exit remains possible. An execution can still retry forever. A non-final tag appears in `stuck` if any reachable snapshot with that tag has no path to a different tag, even through same-tag updates. A tag with `to: []` counts as final for this check.

After a complete search, the verifier follows incoming edges backwards from each goal and from tag exits. Each pass costs O(states + edges). A search cut short by either limit returns `partial` before drawing conclusions about reachability.

If a handler, work projection, key or predicate throws during exploration, `verify` returns `broken` with the original `error`. The trace contains the completed steps to the failing snapshot. When an input caused the exception, `trigger` identifies that input separately so the trace still replays. Invalid search limits throw `RangeError`.

A verified result covers the sampled model. Timers are explored as possible inputs without elapsed time or a record of previously fired keys. Use `manualClock` for actual scheduling. The default structural key ignores object key order and Set/Map insertion order. It distinguishes missing fields from `undefined`, signed zero, non-finite numbers, sparse arrays, dates, errors and byte views. Use a custom `key` for cycles, opaque values or ordering-sensitive data. A custom key groups values within a state tag. Only the first value in each group expands.

| Report                                                                   | Meaning                                                                                    |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `{ _tag: "verified", states }`                                           | search finished, every state tag was reached, none was stuck, all invariants held          |
| `{ _tag: "stranded", states, initial, stranded }`                        | snapshots without a path to `goal`, each with a shortest trace                             |
| `{ _tag: "incomplete", states, unreached, stuck }`                       | invariants held, but some tags were never reached or a snapshot had no path out of its tag |
| `{ _tag: "partial", states, reason, limit }`                             | nothing broke, but `depth` or `maxStates` cut the search off                               |
| `{ _tag: "broken", invariant, initial, trace, step?, error?, trigger? }` | a failed property or exploration error with its shortest completed trace                   |

Use `goal` for a list of all snapshots without a path to the target. The `stranded` report includes their shortest traces. A stuck state or a missing tag takes precedence unless `from` explicitly starts later in the graph, in which case only stuck states preempt `stranded`. Pass a state or bare tag to `from`.

### Replaying a failure

```ts
import { replay } from "@understudy-build/mini-fsm/verify"

if (report._tag === "broken") {
  const result = replay(paymentMachine, report)
  if (result._tag === "diverged") console.log(result.index, result.reason, result.actual)
}

const result = replay(paymentMachine, [
  { _tag: "pay", invoice: "inv-1" },
  { trigger: { _tag: "done", result: "challenged" } },
  "cancel",
])
```

`replay` also accepts an array captured by `onStep`. A recording starts at its first `prev`. Pass `{ initial, trace }` to check a checkpoint explicitly. Replay returns `{ _tag: "replayed", state, records, outputs }` or the first disagreement as `{ _tag: "diverged", index, reason, trigger, expected, actual }`. Indices start at zero. The comparison covers the previous state, resulting state and step, including output order. Replay never dispatches outputs. Use structural data and decode external logs before replay.

`manualClock(initialMs = 0)` provides `now()`, `advance(ms)` and `pending`. Equal deadlines run in registration order. `advance(0)` runs due callbacks. Advancing is synchronous, so await promise continuations separately. More than 10,000 callbacks at the same instant throws.

## Execution order

1. Compute the pure step and validate the work plan. Detach all retiring handles, abort their controllers, then run cleanups. If an abort callback stops the actor, the pending transition never commits.
2. Commit, save, call `onStep`, notify remaining subscribers, then dispatch outputs in order. A subscriber added during notification gets one immediate snapshot. Removing a subscriber takes effect immediately.
3. Notify waiters registered before the step, then start pending state activities, scoped effects, the state timer and keyed work. Ignored and refused steps still notify `onStep` and waiters. A refusal can emit outputs.
4. Drain nested sends in order, including sends queued during startup. Check ownership again on dequeue. Repeated activation during startup counts toward the same budget as nested sends. A `StepLimit` error reports the state and next trigger if the chain exceeds `maxSteps` (default 10,000, configurable up to `Infinity`).

A synchronous failure in a save, observer, output or cleanup leaves siblings free to finish. The caller receives the original error for a single failure or an `AggregateError` for several. Background errors go to `onError`, which defaults to throwing on a microtask.

`stop()` sets `stopped` permanently, interrupts listener and output delivery, drops queued events, cancels work and rejects waits. Later `send()`, `start()` and `subscribe()` calls do nothing. `get()` still returns the last committed state and `can()` returns false.

## Upgrading from 0.9

- Return `undefined` to refuse a transition. Returning the current object accepts it.
- Rename state and scoped `run` to `effect`. Move `catch` inside the effect and use `resetOn` on each timer, invoke or effect in place of node-level `restart`.
- Use `waitForStep` for step records. `waitFor` matches the current or next state. Destructure framework bindings by name.

- `stop()` is terminal. Use the unsubscribe function to pause a view and create a new actor after a permanent stop.
- Move `abortOnUnsubscribe: false` from an invoke to `detached: true` on its state. This keeps all work in that state alive, including chained detached states.
- `transition()` now narrows results for known event handlers. A handler that always changes tags yields only `entered`. Remove branches TypeScript now proves unreachable.
- Synchronous callbacks run to completion before nested sends. A throwing observer no longer prevents sibling delivery.
- Replace `persist(key, schema, { version })` with `persist(key, { schema, version })`. The two-argument plain schema form still works. Handle incompatible versions explicitly and allocate one slot per writer.
- Verification traces now include `step`. Unsupported structural values require a custom verification key. The actor limits synchronous chains and delivers one initial snapshot to subscribers added mid-step.
- Keep the inferred machine type for precise transitions and private inputs. Explicitly widening to `Machine<State, AllEvents>` loses the public event restriction.

## API

| Export                                                             | Signature                                                                                                                                            |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine<{ state, event, internal?, output?, deps? }>()(def)`      | `{ initial, graph, transition, can, done, fail, after, alarms, effect }`                                                                             |
| `actor(machine, options?)`                                         | `{ initial, stopped, start(), get(), send(event), can(event, at?), subscribe(listener), waitFor(matcher, opts?), waitForStep(pred, opts?), stop() }` |
| `matches(state, ...tags)`                                          | narrowing type guard `state is Variant<S, K>`                                                                                                        |
| `match(value, handlers)`                                           | exhaustive branch over any `Tagged` union, returning the union of arm results                                                                        |
| `Slot<State, Saved = State>`                                       | `{ load() => State \| undefined, save(state: Saved), clear?() }`                                                                                     |
| `OutputMeta`                                                       | `{ readonly subscribed: boolean }` passed as the 2nd argument to `onOutput` handlers                                                                 |
| `IllegalTransition`                                                | `Error` with `_tag`, `name`, `from`, `to`, `trigger`                                                                                                 |
| `ActorStopped`                                                     | Rejects pending and future `waitFor()` and `waitForStep()` calls after `stop()`.                                                                     |
| `StepLimit`                                                        | Error with `limit`, `state` and `trigger` when a synchronous chain exceeds `maxSteps`.                                                               |
| `states[tag].detached`                                             | Keep active work running after the last unsubscribe.                                                                                                 |
| `Variant`, `StateOf`, `EventOf`, `OutputOf`, `DepsOf`, `InvokesOf` | type helpers to narrow variants and extract unions and maps from a `Machine` or `Actor`                                                              |
| `/persist` `createPersister(target, options?)`                     | Returns `persist(key, schema or { schema, version?, migrate?, encode? })`.                                                                           |
| `/persist` `encode(state)`, `skip`, `clear`                        | Return a snapshot, preserve the current checkpoint, or remove it.                                                                                    |
| `/persist` `IncompatibleSnapshot`                                  | Restore error with `key`, `version` and `reason` for an unsupported version or failed migration.                                                     |
| `/verify` `eventually`, `stuck`                                    | Named goal predicates and the list of non-final tags with a trapped snapshot.                                                                        |
| `/verify` `verify(machine, options)`                               | `{ _tag: "verified" \| "incomplete" \| "partial" \| "broken", ... }`                                                                                 |
| `/verify` `replay(machine, source)`                                | `{ _tag: "replayed" \| "diverged", ... }`                                                                                                            |
| `/verify` `manualClock(initialMs?)`                                | `{ now(), schedule(ms, callback), advance(ms), pending }`                                                                                            |
| `/react` `useMachine` / `useActor`                                 | `{ state, send, can, actor }` / `{ state, send, can }` or `useActor(a, select) => { state, send }`                                                   |
| `/vue` `useMachine` / `useActor`                                   | `{ state: Readonly<ShallowRef>, send, can, actor }` / `{ state, send, can }` or `{ state, send }` with `select`                                      |
| `/solid` `createMachine` / `createActor`                           | `{ state: Accessor, send, can, actor }` / `{ state, send, can }` or `{ state, send }` with `select`                                                  |
| `/svelte` `createMachine` / `createActor`                          | `{ state, send, can, actor }` / `{ state, send, can }` or `{ state, send }` with `select`                                                            |

With Rolldown minification, the core is about 10.6 kB (4.5 kB gzipped). Persistence and verification are optional imports. The package has no runtime dependencies.

## Licence

MIT
