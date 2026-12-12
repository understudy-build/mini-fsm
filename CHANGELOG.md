# @understudy-build/mini-fsm

## 0.9.0

### Minor Changes

- [#20](https://github.com/understudy-build/mini-fsm/pull/20) [`19bf138`](https://github.com/understudy-build/mini-fsm/commit/19bf1389ddd3837149d641e71c2059a44d3c6efc) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - Add scoped `run` activities, `actor.waitFor`, `OutputMeta` (`{ subscribed }`) on `onOutput`, adapter `actor` return slot, `/verify` `transitions` invariants with canonical state keys, narrowed `machine.done` / `fail` / `after` types, optional-only bare event strings, and safer `after.ms` scheduling (`undefined`, `Infinity`, `RangeError` validation, and >32-bit timer chunking).

## 0.8.0

### Minor Changes

- [#18](https://github.com/understudy-build/mini-fsm/pull/18) [`183d94b`](https://github.com/understudy-build/mini-fsm/commit/183d94bd43d624a991770c4161b11538130ce5ed) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - Add declared runtime dependencies (`deps`), single-shot `invoke`, declarative `after` timers, scoped top-level `on` handlers, exhaustive `onOutput` maps, `match` / `matches`, bare event string shorthand, lazy `initial`, and updated `/verify` exploration ([#17](https://github.com/understudy-build/mini-fsm/issues/17)).

  Breaking changes:

  - Replace positional `machine<State, Event, Output = never>()` with named type arguments `machine<{ state, event, output?, deps? }>()`. `output` is constrained to `Tagged` (`{ readonly _tag: string }`) and `deps` must be a non-callable object.
  - Replace top-level `on: { [event]: handler }` with scoped `on: { [event]: { from: Tag[] | "*", handle } }`. Return `undefined` from `handle` to refuse without weakening graph checks.
  - Rename `StepRecord.event`, `IllegalTransition.event`, and `/verify` `Trace` `.event` to `.trigger` (discriminated union over `event | done | fail | after`).
  - In `/react`, `useMachine` captures `fsm` once on mount and refreshes `deps`, `onOutput`, and `onStep` on every render. Move dynamic closures out of `useMemo` factory machines into `deps` so machines stay module constants.

  New features:

  - Declare runtime dependencies via `deps` on `machine<Spec>()` and pass `deps` (object or `() => deps` getter) to `actor` and all four framework adapters.
  - Add single-shot `invoke: (task) => task({ run, done, fail, key?, abortOnUnsubscribe? })` while keeping `run` / `catch` / `restart` for multi-event streams, plus `actor.stop()` and pure `machine.done` / `machine.fail` / `machine.after`.
  - Add declarative `after: { ms, to, key? }` timers supporting static delays, dynamic/conditional `(state) => number | undefined` delays, debouncing via `key`, and coexistence with `invoke`.
  - Accept exhaustive `{ [tag]: handler }` maps (in addition to single functions) for `onOutput`, export `matches(state, ...tags)` and exhaustive `match(value, handlers)`, accept bare tag strings for payloadless events, and support lazy `initial: () => State`.
  - Export `DepsOf` and `InvokesOf` type helpers, and update `/verify` to fire `after` timers automatically and require typed `invokes` samples for invoking states (including `Promise<any>` and `Promise<unknown>`).

## 0.7.0

### Minor Changes

- [#15](https://github.com/understudy-build/mini-fsm/pull/15) [`065366e`](https://github.com/understudy-build/mini-fsm/commit/065366e5ebde51db441ffabadb8aeda88d299ad6) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - The type helper that narrows a tagged union to the variants with a given tag is now `Variant`: `Variant<State, "loading">` reads as the `loading` variant of `State`.

  Breaking change: `Of` is renamed `Variant`. Replace `Of<U, K>` with `Variant<U, K>`; the type is unchanged.

## 0.6.0

### Minor Changes

- [#12](https://github.com/understudy-build/mini-fsm/pull/12) [`e4b9580`](https://github.com/understudy-build/mini-fsm/commit/e4b958076948bb251da1b2b28a3833d39d3da048) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - The handler's third argument is now `emit`: `(state, event, emit) =>`. It works as `after` did: it queues an output, `transition` collects it into `step.outputs`, and only the actor runs it. The new name matches the `outputs` it fills.

  Breaking changes:

  - The `After` type is now `Emit`.
  - Calling `emit` once its handler has returned throws ``"`emit` was called once its handler returned"``.

- [#14](https://github.com/understudy-build/mini-fsm/pull/14) [`4c74e3a`](https://github.com/understudy-build/mini-fsm/commit/4c74e3aad37a9a7c2fe29731608d08388238a6b7) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - Redesign the core, `/persist`, `/verify`, and framework adapter APIs for stronger compile-time invariants, typed outputs, shared actors, and safer persistence.

  Breaking changes:

  - Rename state `enter` / `reenter` and `machine.enter` to `run` / `restart` and `machine.run` (which now returns `Promise<void>`). `machine` throws at construction time if `restart` names an unhandled event, forbids self-tags in `to`, and forbids `catch` without `run`.
  - Make `emit` carry typed data via an optional third type parameter `machine<State, Event, Output = never>()`. Machines that declare `Output` require `onOutput` on `actor` and adapters; machines without `Output` omit `emit` from handlers.
  - Replace `actor(machine, from?)` and adapter `from?` with an options object `{ initial?, slot?, onStep?, onOutput? }`. `Actor` now exposes `initial` and `can(event, at?)`.
  - Add top-level `on` handlers on `machine`, narrowed `transition(state, event)` return types, and exported `Of`, `StateOf`, `EventOf`, and `OutputOf` type helpers.
  - Add `IllegalTransition.event` and set `IllegalTransition.name = "IllegalTransition"`.
  - In `/persist`: accept `"local"` and `"session"` targets (SSR- and `SecurityError`-safe), allow per-key `{ version }` overrides, rename `discard` to `onDiscard`, add `load` and `json.error` discard reasons, clear keys automatically when saving states outside the schema, and expose `clear()` on slots.
  - In `/verify`: return `{ _tag: "incomplete", states, unreached, stuck }` when any state is unreached or stuck so `verified` guarantees full coverage; add `from`, `maxStates` (`partial` now carries `reason` and `limit`), and state-dependent `events(state)`.
  - Add `useActor` (React, Vue) and `createActor` (Solid, Svelte), add Vue `effectScope` support, and skip `slot` reads during Vue and Solid SSR.

## 0.5.0

### Minor Changes

- [#8](https://github.com/understudy-build/mini-fsm/pull/8) [`5f4b2c9`](https://github.com/understudy-build/mini-fsm/commit/5f4b2c96957c94ac4e811660f05fbce9f565d98f) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - Handlers get a third argument, `after`, that queues a side effect to run once per step. `transition` stays pure: it collects the queue into `step.outputs`, and only the actor runs it, after the listeners and before the new state's `enter`. Outputs never run on restore, on subscribe, in `verify` or in `can`, and a step that throws `IllegalTransition` drops them. React's `useMachine` now runs each step and each new effect through the latest `machine`, so a factory machine rebuilt by `useMemo` keeps its state and uses its new dependencies.

  Breaking changes:

  - `machine.accepts(state, event)` becomes `machine.can(state, event)`, and the actor gains `can(event)`.
  - A guard that returns `state` gives `{ _tag: "refused", outputs }` instead of `stayed` with the same object, even for a `reenter` event. `stayed` always carries a new object. Code that compared `step.state === state` should check for `refused`.
  - `stayed` and `entered` carry `outputs`, so tests that compare a step with `toEqual` need the field.
  - Adapters return `can`: `[state, send, can]` from React, Vue and Solid, and `{ state, send, can }` from Svelte.

- [#10](https://github.com/understudy-build/mini-fsm/pull/10) [`ae33d01`](https://github.com/understudy-build/mini-fsm/commit/ae33d014f073a370172d3834063f4708ef595b5a) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - An actor can load its first state from a slot and save every new state to it. `actor(machine, from?)` takes a state, as before, or a `Slot` (`{ load, save }`). The actor loads the slot once, when it is created, and runs no handler, so no `after` function runs on restore; the restored state's `enter` starts on the first subscribe. Each `stayed` or `entered` step saves the committed state before the listeners run, whether or not anyone subscribes. `ignored` and `refused` steps save nothing, and a `save` that throws comes out of `send` like a listener error.

  New `/persist` subpath: `createPersister(storage, { version, discard })` returns `persist(key, schema)`, a slot over `localStorage` or any `getItem`/`setItem` storage that stores `{ version, state }` as JSON and decodes `state` on load with any Standard Schema (Zod, Valibot, ArkType, Effect Schema through `Schema.toStandardSchemaV1`). Data that isn't JSON, comes from another version or fails the schema is discarded, reported to `discard` and the actor starts from `initial`. A write that fails, such as over the quota, never comes out of `send`: the slot removes the key and reports `save` to `discard`. A schema that leaves out a final state fits its machine without a cast and makes the next visit start fresh. Without storage, as on the server, a slot loads and saves nothing. `/persist` has no runtime dependency.

  The adapters' optional second argument is now `from`: `useMachine(machine, from?)` and `createMachine(machine, from?)` take a state or a slot, read once. On the server and while hydrating, React, Vue and Solid render the state before loading, even when the slot has data on the server, and then move to the saved one, so hydration matches the server. Svelte renders what the slot loads on both sides and patches the server's markup where they differ. The Solid adapter now imports `isServer` from `@solidjs/web`, an optional peer dependency.

### Patch Changes

- [#11](https://github.com/understudy-build/mini-fsm/pull/11) [`49fe7c3`](https://github.com/understudy-build/mini-fsm/commit/49fe7c39f1cedf720cbd3b98fb5d41cb51f93011) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - An effect no longer outlives its last subscriber. When the last listener unsubscribed during the step that entered a state, as a "wait until `loading`, then stop" listener does, that state's `enter` still started with nobody subscribed and its `signal` never aborted. The next subscriber then started a second effect for the same state, and both could send. A step now starts the new state's effect only if someone still subscribes once its listeners and outputs have run, and a listener that subscribes during a step no longer starts the effect a second time.

## 0.4.0

### Minor Changes

- [#6](https://github.com/understudy-build/mini-fsm/pull/6) [`700f537`](https://github.com/understudy-build/mini-fsm/commit/700f537e8a0667de2e7ed05516fd1402ff36c57e) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - `machine.accepts(state, event)` tells whether an event would change the state: `false` when the state has no handler for it or a guard returns `state`. Use it to disable the control that sends the event instead of repeating the machine's rules in the view.

## 0.3.0

### Minor Changes

- [#4](https://github.com/understudy-build/mini-fsm/pull/4) [`03b1ecf`](https://github.com/understudy-build/mini-fsm/commit/03b1ecf3b3bd0df2d39ee45115e78e3843a41295) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - `verify` reports `stuck` alongside `unreached` when it returns `verified`: the reached states that list a way out in `to` but that every sample event ignores or leaves as they are, such as a `pending` state that forgot its `confirm` handler. Tests that compare a `verified` report with `toEqual` need the new field.

### Patch Changes

- [#4](https://github.com/understudy-build/mini-fsm/pull/4) [`03b1ecf`](https://github.com/understudy-build/mini-fsm/commit/03b1ecf3b3bd0df2d39ee45115e78e3843a41295) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - A listener or handler that throws inside an effect's `send` no longer reaches the state's `catch`. The actor reports the error as uncaught on a microtask, so a render bug can't move the machine to a failure state, and an error during a step that leaves the state is no longer dropped silently.

- [#4](https://github.com/understudy-build/mini-fsm/pull/4) [`03b1ecf`](https://github.com/understudy-build/mini-fsm/commit/03b1ecf3b3bd0df2d39ee45115e78e3843a41295) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - `verify` takes its event type from the machine, so inline sample events such as `events: [{ _tag: "start" }, { _tag: "fail" }]` typecheck instead of widening to `{ _tag: string }`.

- [#4](https://github.com/understudy-build/mini-fsm/pull/4) [`03b1ecf`](https://github.com/understudy-build/mini-fsm/commit/03b1ecf3b3bd0df2d39ee45115e78e3843a41295) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - `verify` compares states as JSON with sorted keys, so `{ _tag, level }` and `{ level, _tag }` count as one state instead of two, and the `states` count no longer depends on how a handler orders its keys.

## 0.2.0

### Minor Changes

- [#2](https://github.com/understudy-build/mini-fsm/pull/2) [`978b603`](https://github.com/understudy-build/mini-fsm/commit/978b6032be71edc238b2d7b191b9ee781fe24261) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - Breaking: `transition` returns a `Step` (`ignored`, `stayed` or `entered`) instead of the next state, so callers see an event the state doesn't handle. A same-tag update now keeps the running effect; list the events that should restart it in the state's `reenter`. A state's `catch` turns an error from `enter` into an event, and `enter` errors no longer throw out of `send`. Listeners now see every state before its effect starts, including a subscriber's first state. New `/verify` subpath: `verify(machine, { events, invariants })` sends every sample event in every reachable state and returns `verified` when every state holds the invariants, `partial` when `depth` cut the search off, or `broken` with the shortest trace that breaks one.

## 0.1.0

### Minor Changes

- [`2edec6f`](https://github.com/understudy-build/mini-fsm/commit/2edec6ffe380734cd8545fdc35741838d3a74627) Thanks [@nicolastoulemont](https://github.com/nicolastoulemont)! - First release: `machine` and `actor` over tagged unions. Each state lists the states it may move to, checked at compile time and exposed as `graph`. Adapters: `useMachine` for React and Vue, `createMachine` for Solid 2 and Svelte 5.
