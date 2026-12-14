<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="" src="docs/images/logo.svg" width="88">
  </picture>
  <br>
  mini-fsm
</h1>

mini-fsm runs finite state machines in TypeScript. Each state has a `_tag` and its own data. A **machine** describes how events change state and which outputs they produce. An **actor** holds the current state and delivers those outputs.

The event-driven core is **2.7 kB gzipped** with no runtime dependencies. Add a timer, a request or a subscription where it runs. Bundlers can [drop the helpers you don’t use](#bundle-size).

[Payment](#payment) · [Parallel work](#parallel-work) · [Frameworks](#frameworks) · [Persistence](#persisting-state-persist) · [Verification](#verifying-verify) · [Corpus replays](docs/corpus.md) · [Upgrading](#upgrading-from-09)

## Quick start

```sh
pnpm add @understudy-build/mini-fsm
```

A reader can open a notice and then dismiss it. The machine lists the events each state accepts. The actor starts in `hidden` and processes events immediately.

```ts
import * as f from "@understudy-build/mini-fsm"

const notice = f.machine<{
  state: { _tag: "hidden" } | { _tag: "visible"; message: string }
  event: { _tag: "show"; message: string } | { _tag: "dismiss" }
}>()({
  initial: "hidden",
  states: {
    hidden: {
      to: "visible",
      on: { show: (_, { message }) => ({ _tag: "visible", message }) },
    },
    visible: { to: "hidden", on: { dismiss: "hidden" } },
  },
})

const banner = f.actor(notice)
banner.send({ _tag: "show", message: "Saved" })
console.log(banner.get()) // { _tag: "visible", message: "Saved" }
banner.send("dismiss")
console.log(banner.get()) // { _tag: "hidden" }
banner.stop()
```

The core includes guards, shared handlers, outputs, subscriptions, state waits and storage slots. The [framework adapters](#frameworks) use the same machine and actor.

### Timed notices

To dismiss the notice automatically, add one timer to `visible` and start the actor. Leaving `visible` cancels the timer.

```diff
-    visible: { to: "hidden", on: { dismiss: "hidden" } },
+    visible: {
+      to: "hidden",
+      on: { dismiss: "hidden" },
+      use: f.after(5_000, "hidden"),
+    },

-const banner = f.actor(notice)
+const banner = f.actor(notice).start()
```

For several notices, put `use: f.work(...)` on the machine. The `after` inside its callback schedules one timer per key.

Each notice gets five seconds on screen. Showing B two seconds after A leaves A’s deadline unchanged.

```text
Time   Event        Visible   Deadlines
0 s    Show A       A         A at 5 s
2 s    Show B       A, B      A at 5 s, B at 7 s
5 s    A expires    B         B at 7 s
7 s    B expires    None      None
```

At two seconds, the `f.work` callback lists both timers. The actor recognizes A by its **key**, the notice’s `id`, and keeps its original deadline. Only B gets a new timer. Use `checks.manualClock()` to run the whole example without waiting seven seconds.

```ts
import * as f from "@understudy-build/mini-fsm"
import * as checks from "@understudy-build/mini-fsm/verify"

const notices = f.machine<{
  state: { _tag: "open"; ids: readonly string[] }
  event: { _tag: "show"; id: string } | { _tag: "dismiss"; id: string }
}>()({
  initial: { _tag: "open", ids: [] },
  states: {
    open: {
      to: [],
      on: {
        show: (s, { id }) => (s.ids.includes(id) ? undefined : { ...s, ids: [...s.ids, id] }),
        dismiss: (s, { id }) =>
          s.ids.includes(id) ? { ...s, ids: s.ids.filter((key) => key !== id) } : undefined,
      },
    },
  },
  use: f.work(({ ids }, { after }) => {
    for (const id of ids) after(id, { ms: 5_000, event: { _tag: "dismiss", id } })
  }),
})

const clock = checks.manualClock()
const feed = f.actor(notices, { clock }).start()
feed.send({ _tag: "show", id: "A" })
clock.advance(2_000)
feed.send({ _tag: "show", id: "B" })
clock.advance(3_000)
console.log(feed.get().ids) // ["B"]
clock.advance(2_000)
console.log(feed.get().ids) // []
feed.stop()
```

Omit `clock` for real time. Here `start()` keeps the actor running until `stop()` ends it permanently. In a view, subscribe without calling `start()`. The first subscription starts work and the last unsubscribe cancels it unless the state is [detached](#debounced-auto-save-queue).

### Which kind of work fits?

Choose the owner of the work. Put `use` on a state for work that ends on exit. Put it on the machine for work that spans states. The state and machine helpers come from `import * as f from "@understudy-build/mini-fsm"`.

| What needs to run?                                  | Declaration                                    | Example                                                                               |
| --------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| One request in a state                              | `use: f.invoke({ run, done, fail })`           | [Confirm a payment](#payment)                                                         |
| One timer in a state                                | `use: f.after(ms, to)`                         | [Save after the user stops typing](#debounced-auto-save-queue)                        |
| One subscription in a state                         | `use: f.effect(start)`                         | [Listen for search results](tests/search.ts)                                          |
| Subscriptions across a fixed group of states        | `use: f.effects({ session: { from, start } })` | [Keep a session open while working and saving](tests/core/invoke.test.ts#L1094-L1117) |
| A changing set of timers, requests or subscriptions | `use: f.work(describe)`                        | [Watch one stream per visible game](#parallel-work)                                   |
| A one-time consequence of a transition              | `emit(output)`                                 | [Redirect to the bank](#payment)                                                      |

A state can pair a timer with a request or a subscription. In this example, the first outcome wins. A timeout aborts the request, and leaving `paying` cancels the timer. TypeScript infers `result` from `deps.pay` and checks both destinations against `to`.

```ts
paying: {
  to: ["paid", "failed"],
  use: [
    f.invoke({
      run: ({ invoice }, { deps, signal }) => deps.pay(invoice, { signal }),
      done: (_, result) => ({ _tag: "paid", receipt: result.id }),
      fail: "failed",
    }),
    f.after(10_000, "failed"),
  ],
}
```

Either order works. At the machine level, pair `f.work` with `f.effects` the same way. TypeScript and the runtime reject duplicates and incompatible pairs.

## Payment

This example handles a bank challenge. It uses `f.invoke` for each request and `f.after` for the redirect timeout. It shares cancellation across two states. Each request owns its success and failure handlers. A redirect is a one-shot output.

```ts
import * as f from "@understudy-build/mini-fsm"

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

export const isPaymentBusy = (state: Payment) => f.matches(state, "paying", "confirming")

export const paymentMachine = f.machine<{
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
      to: "paying",
      on: { pay: (_, { invoice }) => ({ _tag: "paying", invoice }) },
    },
    paying: {
      to: ["idle", "confirming"],
      use: f.invoke({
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
      use: f.invoke({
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
      to: "idle",
      use: f.after(10_000, "idle"),
    },
  },
})

export const startPayment = (deps: PaymentDeps, onOutput: f.OutputHandler<PaymentOutput>) =>
  f.actor(paymentMachine, { deps, onOutput }).start()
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

Use a single tag for one destination (`to: "paying"`) and an array for several (`to: ["idle", "confirming"]`). If the destination needs data, the handler supplies it. Omit `to` for a final state (`paid: {}`, equivalent to `to: []`). Same-tag updates are always allowed.

Return `undefined` to refuse a transition in `on`, a shared handler, the `to` callback of `f.after`, or the `done` or `fail` callback of `f.invoke`. Returning the current state accepts the event. The step is `stayed` unless a resource restarts. A bare `return` works in a guard. For a handler that always refuses, write `return undefined` so TypeScript 5.9 infers the expected return type.

Use top-level `on` to share a handler across states. TypeScript narrows the state to the tags in `from`.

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

- Events: `send("cancel")`, `can("retry")`, `transition(state, "cancel")`, `catch: () => "fail"` in `f.effect`
- States: `initial: "idle"`, `f.actor(m, { initial: "idle" })`, static targets (`cancel: "idle"`, `to: "idle"`, `done: "saved"`, `fail: "idle"`), and handler returns (`() => "idle"`)
- Outputs: `emit("saved")`

Variants with required fields always require an explicit object (`{ _tag, ... }`).

Compile-time checks fail the build when:

- `states` misses a tag from `state` or adds an unknown one
- `to` names an unknown tag or the state itself
- an event handler, `f.invoke` or `f.after` changes the tag to one missing from `to`
- a scoped `on` handler targets a tag forbidden by any state in `from`, or a top-level `f.effects` entry names an unknown state tag
- `on` or `resetOn` names an unknown event
- a state combines `f.invoke` with `f.effect`, or the request’s `run` does not return a `Promise`
- `machine.done(state, result)` passes a wrong result type for a narrowed invoking state
- `f.actor` or an adapter omits `deps` or `onOutput` when declared, or misses a key in an `onOutput` map

`f.machine` checks `initial`, `to` and `from` at construction. Each explicit `resetOn` event must have a handler in that state. An undeclared destination at runtime throws `f.IllegalTransition` with `from`, `to` and `trigger`.

### Pure steps and `can`

`machine.transition(state, event)`, `machine.done(state, result)`, `machine.fail(state, error)`, and `machine.after(state)` are pure and return a result of type `f.Step`.

| Step                                  | Meaning                                                           |
| ------------------------------------- | ----------------------------------------------------------------- |
| `{ _tag: "ignored" }`                 | no handler for the trigger in this state                          |
| `{ _tag: "refused", outputs }`        | handler returned `undefined` (even for a `resetOn` / `key` event) |
| `{ _tag: "stayed", state, outputs }`  | same tag, without restarting the current activity or timer        |
| `{ _tag: "entered", state, outputs }` | new tag, or activity/timer restarted via `resetOn` / `key`        |

`can(state, event)` is `true` for `stayed` and `entered`, and `false` for `ignored` and `refused`. It discards outputs, so UI controls can derive `disabled` directly from machine rules.

Use `f.matches(state, ...tags)` to narrow a state. `f.match` checks that every tag has a handler and returns the union of their results.

```tsx
import * as f from "@understudy-build/mini-fsm"

f.match(payment.get(), {
  idle: () => <button onClick={() => payment.send({ _tag: "pay", invoice })}>Pay</button>,
  paying: ({ invoice }) => <Spinner label={`Paying ${invoice}`} />,
  confirming: () => <Spinner label="Confirming" />,
  redirecting: () => <p>Redirecting...</p>,
})
```

`machine.graph` always exposes arrays. For example, `to: "paying"` gives `paymentMachine.graph.idle` the value `["paying"]`. An empty array identifies a final state. Effect's `Schema.TaggedStruct` and `Data.TaggedEnum` produce `_tag` directly.

## Parallel work

In the [scoreboard example](tests/corpus/ownership.test.ts#L98-L106), the dashboard shows A and B. Hide B, then show it again before the first stream finishes closing. The new stream reports 12. The old one reports 8. Checking whether B is visible would accept both scores.

Declare one stream per visible game in `f.work`. The actor keeps A running, aborts the first B stream when its key disappears and gives the replacement a fresh `send` function. Only the replacement can update B, so the score stays at 12. This also covers [events already in the queue](tests/core/work.test.ts#L45-L56).

The actor compares the complete set of keys each time the active state changes. That costs a pass over the declared work. The [corpus guide](docs/corpus.md#who-owns-the-callback) compares this with managing subscriptions by hand.

The [outbox](tests/corpus/outbox.ts) assigns an undo timer to each held reply. It starts only the first outstanding request in each conversation. When a request settles, a handler removes that message from the queue, which makes the next one eligible. Other conversations proceed independently.

```ts
use: f.work(({ held, posts }, { after, task }) => {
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
})
```

| Declaration inside `work`                          | Lifetime                                                                                                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run(key, ({ send, signal, deps, clock }) => ...)` | A stream, observer or [child actor](tests/corpus/ownership.test.ts). Return an optional cleanup function or a promise of one. Returning `child.start().stop` ties the child to this key. |
| `task(key, { run, done, fail })`                   | One promise. The mappers turn success or failure into an event. The actor drops stale outcomes before mapping.                                                                           |
| `after(key, { ms, event })`                        | Fire once after a relative delay. A fresh activation starts the full delay again.                                                                                                        |
| `after(key, { at, event })`                        | Fire once at an absolute time in the clock’s milliseconds. Store the deadline in state to preserve it on reload. Overdue alarms run on the next timer turn.                              |

Keep time values within the safe numeric range for milliseconds. Keep `work` synchronous and pure. Put effects inside the callbacks. Keys are strings or finite numbers, unique across the whole plan. The actor checks the plan before replacing live resources. Changing the kind of work or the timer’s delay or deadline replaces it. An unchanged timer uses the latest event payload. A retained request or stream keeps its original closure. Include a revision in the key when a new attempt should supersede the old one. A completed key stays dormant until it leaves the plan or the actor reactivates.

Removal aborts the signal and calls cleanup, including cleanups that arrive after cancellation. The actor starts replacements without waiting for asynchronous cleanup. Model an explicit releasing state for exclusive resources. The actor runs every cleanup even if one throws. Synchronous cleanup errors reach the caller. Rejected cleanup promises and unexpected background failures go to `onError`.

Declare worker messages such as `expire` and `settle` under `internal` in `f.machine<{ state, event, internal, output?, deps? }>()`. Public and internal event tags must be disjoint. Use `event: never` for a fully autonomous worker. Actor and adapter `send` and `can` only accept public events. Pure transitions, work, logs and verification see both unions. `f.EventOf<typeof running>` exposes public events. `f.EventOf<typeof machineDefinition>` includes internal events too. This is a TypeScript boundary. Decode wire input before dispatch.

## State activities and outputs

For a single request tied to one state, `f.invoke` usually needs fewer types than `task` because its outcomes go straight to handlers. State activities can coexist with keyed work.

- `f.invoke({ run, done, fail })` runs one request. Supply `run(state, { deps?, signal })`, `done` and `fail`. A successful or failed settlement uses the latest state. Returning the same tag starts another request. Returning `undefined` refuses the step.
- `f.after(ms, to)` schedules a transition. Use `f.after({ ms, to, resetOn, key })` to control restarts. A delay can depend on the snapshot. `undefined` or `Infinity` disables the timer. A negative or invalid delay throws `RangeError`. The clock splits long delays into chunks.
- `f.effect` starts a stream or observer. Supply a function `(state, { deps?, send, signal }) => void | Promise<void>` or `{ start, catch?, key?, resetOn? }`. A state can declare at most one of `f.effect` and `f.invoke`. A machine-level `use: f.effects({ [name]: { from, start, catch?, key? } })` can span states. It stays active within `from` until its key changes.
- Each state timer, effect or invoke can set its own `key` or `resetOn`. A changed key (compared with `Object.is`) or an accepted same-tag event matching `resetOn` restarts just that resource. Use one tag, a tag array, or `"*"` for all events.
- `emit` queues one-shot outputs. The actor dispatches them through `onOutput` in order. Check `meta.subscribed` to suppress UI notifications after unmount. Outputs never replay on restore, subscribe, `can`, or `verify`.
- `detached: true` belongs on the state. Once active, the actor keeps its timers, invokes, effects and keyed work alive after the last unsubscribe. It can start more work in that state and continue through other detached states. Entering an ordinary state with no subscribers or pin tears down the effects. Sending an event to an idle actor changes state without activating work. A later subscription or `start()` activates it again.

### Awaiting states and steps (`waitFor` and `waitForStep`)

`actor.waitFor(matcher, { signal? })` resolves with the current or first future matching snapshot. Pass a tag, a list of tags or a predicate. Tags and type guards narrow the result.

```ts
const settled = running.waitFor(["saved", "failed"], { signal })
running.send("save")
const result = await settled
```

For lower-level step inspection (including `ignored`, `refused`, `trigger`, and `outputs`), use `actor.waitForStep(predicate, { signal? })`, which resolves with the first subsequent `f.StepRecord` (`{ prev, trigger, step }`). Register `waitForStep` **before** calling `send` so follow-up steps produced inside the same synchronous drain are not missed.

Neither method subscribes or starts work. `waitFor` restores a deferred slot before checking the state. Pass an `AbortSignal` to cancel a wait. Stopping an actor rejects pending and future waits with `f.ActorStopped`, even when the current snapshot matches.

### Debounced auto-save queue

Each edit resets the debounce timer. While a save runs, later edits replace the queued draft. A detached `saving` state lets the active and queued saves finish after the editor unmounts.

```ts
import * as f from "@understudy-build/mini-fsm"

type AutoSave =
  | { readonly _tag: "idle" }
  | { readonly _tag: "editing"; readonly draft: string }
  | { readonly _tag: "saving"; readonly current: string; readonly queued?: string }
  | { readonly _tag: "failed"; readonly draft: string }

export const autoSaveMachine = f.machine<{
  state: AutoSave
  event: { readonly _tag: "edit"; readonly draft: string } | { readonly _tag: "retry" }
  deps: { readonly save: (draft: string, signal: AbortSignal) => Promise<void> }
}>()({
  initial: { _tag: "idle" },
  states: {
    idle: {
      to: "editing",
      on: { edit: (_, { draft }) => ({ _tag: "editing", draft }) },
    },
    editing: {
      to: "saving",
      on: { edit: (_, { draft }) => ({ _tag: "editing", draft }) },
      use: f.after({
        ms: 1_500,
        resetOn: "edit",
        to: (s) => ({ _tag: "saving", current: s.draft }),
      }),
    },
    saving: {
      to: ["idle", "failed"],
      detached: true,
      on: { edit: (s, { draft }) => ({ ...s, queued: draft }) },
      use: f.invoke({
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

Each example imports its framework adapter as `f` in a separate module. For a local actor, `f.useMachine` or `f.createMachine` returns `{ state, send, can, actor }`. For a shared actor, `f.useActor` or `f.createActor` returns `{ state, send, can }`. Pass a selector to get `{ state, send }` and subscribe only to changes in the selected value, compared with `Object.is`.

`deps` accepts an object or a getter. A getter lets frameworks that run setup once read the latest props.

### React

```tsx
import * as f from "@understudy-build/mini-fsm/react"

const PaymentView = () => {
  const {
    state: payment,
    send,
    can,
  } = f.useMachine(paymentMachine, {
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

React captures `fsm`, `initial`, `slot`, `clock` and `maxSteps` on mount. It reads `onError`, `deps`, `onOutput` and `onStep` from the latest committed render. `send` stays stable and `can` is memoized per rendered snapshot. Share an actor with `f.useActor(shared)` or narrow updates with `f.useActor(shared, (s) => s._tag)`.

### Vue

```vue
<script setup lang="ts">
import * as f from "@understudy-build/mini-fsm/vue"

const { state, send, can } = f.useMachine(paymentMachine, {
  deps: () => ({ pay: props.pay, confirm: props.confirm }),
  onOutput: { redirect, payFailed },
})
</script>
```

`state` is a `Readonly<ShallowRef<State>>` and `can` tracks `state.value`. Inside a component, activities start on mount; inside an `effectScope` outside a component (such as a Pinia store), subscription starts immediately and cleans up on `onScopeDispose`. Use `f.useActor(shared)` or `f.useActor(shared, (s) => s._tag)` for shared actors.

### Solid

```tsx
import * as f from "@understudy-build/mini-fsm/solid"

const { state, send, can } = f.createMachine(paymentMachine, { deps, onOutput })
```

Requires Solid 2 and `@solidjs/web`. `state()` is an accessor, `can(event)` tracks it, and activities start on `onSettled`. Use `f.createActor(shared)` or `f.createActor(shared, (s) => s._tag)` for shared actors.

### Svelte

```svelte
<script lang="ts">
  import * as f from "@understudy-build/mini-fsm/svelte"

  const payment = f.createMachine(paymentMachine, { deps, onOutput })
</script>

<button onclick={() => payment.send({ _tag: "pay", invoice: "inv-42" })}>Pay</button>
```

Requires Svelte 5.7. Read `payment.state` on the object (destructuring breaks reactivity). Activities stay active while a template or `$effect` reads `state` or calls `can`. Use `f.createActor(shared)` or `f.createActor(shared, (s) => s._tag)` with runes, or read a shared actor as `$payment` with Svelte stores.

## Persisting state (`/persist`)

`f.actor(machine, { initial?, slot?, ... })` and all adapters accept a storage slot of type `f.Slot` (`{ load, save, clear? }`). `/persist` creates slots over Web Storage validated with any synchronous [Standard Schema](https://standardschema.dev) (Zod, Valibot, ArkType, or Effect Schema via `Schema.toStandardSchemaV1`):

```ts
import * as f from "@understudy-build/mini-fsm"
import * as storage from "@understudy-build/mini-fsm/persist"
import { z } from "zod"

const CartSchema = z.discriminatedUnion("_tag", [
  z.object({ _tag: z.literal("cart"), items: z.array(z.string()) }),
  z.object({ _tag: z.literal("paying"), items: z.array(z.string()), attempt: z.string() }),
])

const persist = storage.createPersister("local", {
  onDiscard: (key, reason) => console.warn(`Dropped ${key}: ${reason._tag}`),
})

type Checkout = z.output<typeof CartSchema> | { _tag: "paid" }
const cartSlot = persist("cart", {
  schema: CartSchema,
  version: 1,
  encode: (state: Checkout) => {
    if (state._tag === "paying") return storage.skip
    if (state._tag === "paid") return storage.clear
    return state
  },
})
export const cart = f.actor(cartMachine, { slot: cartSlot, onOutput })
```

Key rules:

- `"local"` and `"session"` return `undefined` during server rendering and catch `SecurityError` in restricted iframes. You can also pass any `{ getItem, setItem, removeItem }` storage or `undefined`.
- `encode` chooses what to save. Here `storage.skip` keeps the last cart while payment is in flight. `storage.clear` removes it after confirmation. The schema checks any projected snapshot. If it rejects the projection, the slot reports `invalid` and keeps the previous checkpoint.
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

An unsupported version or failed migration reports `version` or `migration` and throws `storage.IncompatibleSnapshot` before an actor can start from the wrong state. Inspect `error.key`, `error.version` and `error.reason`. Leave the checkpoint intact until a compatible release or an explicit reset.

### Async backends

`load` is synchronous. For IndexedDB or AsyncStorage, read before creating the actor. This alternative uses the same `CartSchema` and `Checkout` types as the example above.

```ts
import * as f from "@understudy-build/mini-fsm"
import { get, set } from "idb-keyval"

const parsed = CartSchema.safeParse(await get<unknown>("cart"))
const slot: f.Slot<Checkout> = {
  load: () => (parsed.success ? parsed.data : undefined),
  save: (state) => void set("cart", state).catch(report),
}
const cart = f.actor(cartMachine, { slot, onOutput })
```

### Server rendering

These rules apply to actors created by the adapters. A shared `f.actor(...)` reads its slot at creation. React and Svelte also restore before an explicit `start()`, `send()` or `waitFor()` that precedes the first subscription. A wait alone still starts no work.

| Adapter | Server rendering and hydration                                                                        |
| ------- | ----------------------------------------------------------------------------------------------------- |
| React   | Renders `actor.initial` on the server and during hydration. Restores the slot on client subscription. |
| Vue     | Skips the slot on the server. Hydration renders `actor.initial`, then syncs on mount.                 |
| Solid   | Skips the slot on the server. Hydration renders `actor.initial`, then syncs on settle.                |
| Svelte  | Skips the slot on the server. The first reactive subscription restores the saved state.               |

## Server workflows

For database-backed workflows, skip `f.actor`, call `transition`, guard writes with optimistic locking, and store `step.outputs` in an outbox table inside the same transaction:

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

Can the customer still leave checkout after the bank asks for confirmation? Give `f.verify` the events and request outcomes to try. It explores the shortest paths first, without calling the bank.

```ts
import * as f from "@understudy-build/mini-fsm/verify"

const report = f.verify(paymentMachine, {
  events: [{ _tag: "pay", invoice: "inv-1" }, "cancel"],
  eventually: {
    "can leave checkout": (s) => s._tag === "idle" || s._tag === "redirecting",
  },
  invokes: {
    paying: { done: ["paid", "challenged"] },
    confirming: { done: [{ _tag: "paid" }, { _tag: "redirect", url: "https://bank.example" }] },
  },
})
```

`invokes` requires result samples for each invoking state. A void result defaults to `[undefined]` and failures default to `[new Error("fail")]`. The verifier tries enabled state timers and all alarms returned by `machine.alarms(state)`. Supply `events` for public actions and any internal messages that a stream or keyed task can produce. No request or timer actually runs.

Use `invariants` to check snapshots and `transitions` to inspect every attempted step, including refusals, ignored inputs and previously visited states. `from` overrides the initial state. Defaults are `depth: 12` and `maxStates: 10_000`. The search stores a parent pointer per discovered state and builds a trace only when a property fails.

Each `eventually` predicate asks whether **every reachable state has at least one path to the goal**. From `confirming`, cancellation leads to `idle`, so cancellation counts as leaving checkout. This check says nothing about whether payment succeeds. Even an endless retry loop passes if an exit remains possible.

A non-final tag appears in `stuck` if any reachable snapshot with that tag has no path to a different tag. In the [scanner example](tests/core/verify.test.ts#L797-L838), only page 0 accepts `submit`. After `next`, the scanner cycles between pages 1 and 2. Adding `reset` to the sample events gives both pages a path back to page 0. A tag with `to: []` counts as final for this check.

After a complete search, the verifier follows incoming edges backwards from each goal and from tag exits. Each pass costs O(states + edges). A search cut short by either limit returns `partial` before drawing conclusions about reachability.

If a handler, work projection, key or predicate throws during exploration, `f.verify` returns `broken` with the original `error`. The trace contains the completed steps to the failing snapshot. When an input caused the exception, `trigger` identifies that input separately so the trace still replays. Invalid search limits throw `RangeError`.

A verified result covers the sampled model. Timers are explored as possible inputs without elapsed time or a record of previously fired keys. Use `f.manualClock()` for actual scheduling. The default structural key ignores object key order and Set/Map insertion order. It distinguishes missing fields from `undefined`, signed zero, non-finite numbers, sparse arrays, dates, errors and byte views. Use a custom `key` for cycles, opaque values or ordering-sensitive data. A custom key groups values within a state tag. Only the first value in each group expands.

| Report                                                                   | Meaning                                                                                    |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `{ _tag: "verified", states }`                                           | search finished, every state tag was reached, none was stuck, all invariants held          |
| `{ _tag: "stranded", states, initial, stranded }`                        | snapshots without a path to `goal`, each with a shortest trace                             |
| `{ _tag: "incomplete", states, unreached, stuck }`                       | invariants held, but some tags were never reached or a snapshot had no path out of its tag |
| `{ _tag: "partial", states, reason, limit }`                             | nothing broke, but `depth` or `maxStates` cut the search off                               |
| `{ _tag: "broken", invariant, initial, trace, step?, error?, trigger? }` | a failed property or exploration error with its shortest completed trace                   |

Use `goal` to list **all** snapshots without a path to one target. The `stranded` report includes their shortest traces. Stuck states and missing tags take precedence. When `from` specifies a state or bare tag, earlier tags can be unreachable, so only stuck states take precedence. Named `eventually` checks run first and return the shortest counterexample across goals.

### Replaying a failure

```ts
import * as f from "@understudy-build/mini-fsm/verify"

if (report._tag === "broken") {
  const result = f.replay(paymentMachine, report)
  if (result._tag === "diverged") console.log(result.index, result.reason, result.actual)
}

const result = f.replay(paymentMachine, [
  { _tag: "pay", invoice: "inv-1" },
  { trigger: { _tag: "done", result: "challenged" } },
  "cancel",
])
```

`f.replay` also accepts an array captured by `onStep`. A recording starts at its first `prev`. Pass `{ initial, trace }` to check a checkpoint explicitly. Replay returns `{ _tag: "replayed", state, records, outputs }` or the first disagreement as `{ _tag: "diverged", index, reason, trigger, expected, actual }`. Indices start at zero. The comparison covers the previous state, resulting state and step, including output order. Replay never dispatches outputs. Use structural data and decode external logs before replay.

`f.manualClock(initialMs = 0)` provides `now()`, `advance(ms)` and `pending`. Equal deadlines run in registration order. `advance(0)` runs due callbacks. Advancing is synchronous, so await promise continuations separately. The clock rejects nested calls to `advance` and throws a `RangeError` if more than 10,000 callbacks are due at the same instant.

## Execution order

1. Compute the pure step and validate the work plan. Detach all retiring handles, abort their controllers, then run cleanups. If an abort callback stops the actor, the pending transition never commits.
2. Commit, save, call `onStep`, notify remaining subscribers, then dispatch outputs in order. A subscriber added during notification gets one immediate snapshot. Removing a subscriber takes effect immediately.
3. Notify waiters registered before the step, then start pending state activities, scoped effects, the state timer and keyed work. Ignored and refused steps still notify `onStep` and waiters. A refusal can emit outputs.
4. Drain nested sends in order, including sends queued during startup. Check ownership again on dequeue. Repeated activation during startup counts toward the same budget as nested sends. The `f.StepLimit` error reports the state and next trigger if the chain exceeds `maxSteps` (default 10,000, configurable up to `Infinity`).

A synchronous failure in a save, observer, output or cleanup leaves siblings free to finish. The caller receives the original error for a single failure or an `AggregateError` for several. Background errors go to `onError`, which defaults to throwing on a microtask.

If a timer fails to start during activation, the actor rolls back that activation. If scheduling fails after a transition commits, the actor starts the other jobs and processes queued events before throwing. The next accepted update retries any failed timer still needed, even if the handler returns the same state object.

`stop()` sets `stopped` permanently, interrupts listener and output delivery, drops queued events, cancels work and rejects waits. Later `send()` and `start()` calls do nothing. `get()` still returns the last committed state and `can()` returns false. A new `subscribe()` call delivers that final snapshot once, without retaining the listener or restarting work. This keeps Svelte store reads available after shutdown.

## Upgrading from 0.9

Keep the same namespace import and the same `f.machine` and `f.actor` calls. Move each activity to `use`. Pass the request configuration to `f.invoke` and the delay and target to `f.after`.

```diff
 import * as f from "@understudy-build/mini-fsm"

-  invoke: (task) => task({ run, done, fail }),
-  after: { ms: 10_000, to: "expired" },
+  use: [f.invoke({ run, done, fail }), f.after(10_000, "expired")],
```

| In 0.9                                             | Now                                                                                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Return the current state object to refuse an event | Return `undefined`. Returning the current object accepts the event.                                                                         |
| State or scoped `run`                              | Set `use: f.effect({ start, catch: onError })` on a state or `use: f.effects({ session: { from, start, catch: onError } })` on the machine. |
| State-level `restart`                              | Set `resetOn` on each timer, invoke or effect that should restart.                                                                          |
| `waitFor(predicate)` inspects step records         | Use `waitForStep(predicate)` for records. `waitFor` checks the current state, then waits for a match.                                       |
| React, Vue and Solid return tuples                 | Destructure `{ state, send, can, actor }` by name from the local machine binding.                                                           |
| `stop()` followed by a new subscription            | Unsubscribe to pause a view. `stop()` ends the actor permanently and rejects pending and future waits with `f.ActorStopped`.                |
| `abortOnUnsubscribe: false` on an invoke           | Set `detached: true` on its state. All work in that state survives unmount, including work in subsequent detached states.                   |
| `persist(key, schema, { version })`                | Use `persist(key, { schema, version })`. The plain `persist(key, schema)` form still works.                                                 |

Keep the inferred machine type. A handler that always changes tags now yields only `entered`, so remove branches TypeScript proves unreachable. Widening to `f.Machine<State, AllEvents>` also loses the distinction between public and internal events.

Check [execution order](#execution-order) if you send events during startup or from observers. Nested sends queue, sibling observers still run if one throws, and `maxSteps` limits synchronous chains.

Use one [storage slot](#upgrading-snapshots) per writer and handle `IncompatibleSnapshot` on restore. [Verification](#verifying-verify) traces include `step`. Supply a custom verification key for values the default comparison cannot represent.

## API

`f` refers to the package root unless the row names a subpath. When an example uses two entry points, `f` stays on the root and the second namespace is `checks` for `/verify` or `storage` for `/persist`.

| API                                                                            | Contract                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `f.machine<{ state, event, internal?, output?, deps? }>()(def)`                | `{ initial, graph, transition, can, done, fail, after, alarms, effect }`                                                                                   |
| `states[tag].use`                                                              | `f.after(ms, to)` or `f.after({ ms, to, key?, resetOn? })`, optionally paired with `f.invoke(config)` or `f.effect(startOrConfig)`. Each also works alone. |
| Machine-level `use`                                                            | `f.effects({ name: { from, start, key?, catch? } })`, `f.work((state, { run, task, after }) => …)`, or both. See [parallel work](#parallel-work).          |
| `machine.alarms(state)`                                                        | Collect keyed timers without starting them or reading the clock.                                                                                           |
| `f.actor(machine, options?)`                                                   | `{ initial, stopped, start(), get(), send(event), can(event, at?), subscribe(listener), waitFor(matcher, opts?), waitForStep(pred, opts?), stop() }`       |
| `f.matches(state, ...tags)`                                                    | narrowing type guard `state is f.Variant<S, K>`                                                                                                            |
| `f.match(value, handlers)`                                                     | exhaustive branch over any `f.Tagged` union, returning the union of arm results                                                                            |
| `f.Slot<State, Saved = State>`                                                 | `{ load() => State \| undefined, save(state: Saved), clear?() }`                                                                                           |
| `f.OutputMeta`                                                                 | `{ readonly subscribed: boolean }` passed as the 2nd argument to `onOutput` handlers                                                                       |
| `f.IllegalTransition`                                                          | `Error` with `_tag`, `name`, `from`, `to`, `trigger`                                                                                                       |
| `f.ActorStopped`                                                               | Rejects pending and future `waitFor()` and `waitForStep()` calls after `stop()`.                                                                           |
| `f.StepLimit`                                                                  | Error with `limit`, `state` and `trigger` when a synchronous chain exceeds `maxSteps`.                                                                     |
| `states[tag].detached`                                                         | Keep active work running after the last unsubscribe.                                                                                                       |
| `f.Variant`, `f.StateOf`, `f.EventOf`, `f.OutputOf`, `f.DepsOf`, `f.InvokesOf` | Narrow a tagged union or extract state, event and output types. `f.DepsOf` and `f.InvokesOf` extract dependencies and request results from a machine.      |
| `/persist` `storage.createPersister(target, options?)`                         | Returns `persist(key, schema or { schema, version?, migrate?, encode? })`.                                                                                 |
| `/persist` `encode(state)`, `storage.skip`, `storage.clear`                    | Return a snapshot, preserve the current checkpoint, or remove it.                                                                                          |
| `/persist` `storage.IncompatibleSnapshot`                                      | Restore error with `key`, `version` and `reason` for an unsupported version or failed migration.                                                           |
| `/verify` `eventually`, `stuck`                                                | Named goal predicates and the list of non-final tags with a trapped snapshot.                                                                              |
| `/verify` `f.verify(machine, options)`                                         | `{ _tag: "verified" \| "stranded" \| "incomplete" \| "partial" \| "broken", ... }`                                                                         |
| `/verify` `f.replay(machine, source)`                                          | `{ _tag: "replayed" \| "diverged", ... }`                                                                                                                  |
| `/verify` `f.manualClock(initialMs?)`                                          | `{ now(), schedule(ms, callback), advance(ms), pending }`                                                                                                  |
| `/react` `f.useMachine` / `f.useActor`                                         | `{ state, send, can, actor }` / `{ state, send, can }` or `f.useActor(a, select) => { state, send }`                                                       |
| `/vue` `f.useMachine` / `f.useActor`                                           | `{ state: Readonly<ShallowRef>, send, can, actor }` / `{ state, send, can }` or `{ state, send }` with `select`                                            |
| `/solid` `f.createMachine` / `f.createActor`                                   | `{ state: Accessor, send, can, actor }` / `{ state, send, can }` or `{ state, send }` with `select`                                                        |
| `/svelte` `f.createMachine` / `f.createActor`                                  | `{ state, send, can, actor }` / `{ state, send, can }` or `{ state, send }` with `select`                                                                  |

## Bundle size

With `import * as f from "@understudy-build/mini-fsm"`, a bundler can drop unused helpers when you access exports directly, as in `f.machine` and `f.actor`. Passing the entire namespace to another function can retain more code.

The core row includes `f.machine`, `f.actor`, `f.match`, `f.matches`, `f.ActorStopped`, `f.IllegalTransition` and `f.StepLimit`. Each activity row includes `f.machine`, `f.actor` and the named helpers. Totals count shared code once.

| Library imports                                          | Minified | Gzipped |
| -------------------------------------------------------- | -------: | ------: |
| Event-driven core                                        |  6,008 B | 2,730 B |
| `f.invoke`                                               |  9,240 B | 3,972 B |
| `f.after`                                                |  9,541 B | 4,146 B |
| `f.effect`                                               | 10,118 B | 4,293 B |
| `f.effects`                                              | 10,120 B | 4,294 B |
| `f.after` and `f.invoke`                                 | 10,307 B | 4,401 B |
| Keyed `f.work` (includes `run`, `task` and keyed timers) | 11,365 B | 4,784 B |
| All root exports                                         | 14,067 B | 5,677 B |

Run `pnpm build && pnpm size` to reproduce the measurements. [The size check](scripts/size.mjs) minifies the built package with Rolldown, applies Node’s default gzip compression and checks which activity implementations remain in the source bundles. `pnpm check` fails if the core reaches 3,000 gzipped bytes. These figures exclude application code, persistence, verification and framework adapters.

## Licence

MIT
