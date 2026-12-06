---
"@understudy-build/mini-fsm": minor
---

Redesign the core, `/persist`, `/verify`, and framework adapter APIs for stronger compile-time invariants, typed outputs, shared actors, and safer persistence.

Breaking changes:

- Rename state `enter` / `reenter` and `machine.enter` to `run` / `restart` and `machine.run` (which now returns `Promise<void>`). `machine` throws at construction time if `restart` names an unhandled event, forbids self-tags in `to`, and forbids `catch` without `run`.
- Make `emit` carry typed data via an optional third type parameter `machine<State, Event, Output = never>()`. Machines that declare `Output` require `onOutput` on `actor` and adapters; machines without `Output` omit `emit` from handlers.
- Replace `actor(machine, from?)` and adapter `from?` with an options object `{ initial?, slot?, onStep?, onOutput? }`. `Actor` now exposes `initial` and `can(event, at?)`.
- Add top-level `on` handlers on `machine`, narrowed `transition(state, event)` return types, and exported `Of`, `StateOf`, `EventOf`, and `OutputOf` type helpers.
- Add `IllegalTransition.event` and set `IllegalTransition.name = "IllegalTransition"`.
- In `/persist`: accept `"local"` and `"session"` targets (SSR- and `SecurityError`-safe), allow per-key `{ version }` overrides, rename `discard` to `onDiscard`, add `load` and `json.error` discard reasons, clear keys automatically when saving states outside the schema, and expose `clear()` on slots.
- In `/verify`: return `{ _tag: "incomplete", states, unreached, stuck }` when any state is unreached or stuck so `verified` guarantees full coverage; add `from`, `maxStates` (`partial` now carries `reason` and `limit`), and state-dependent `events(state)`.
- Add `useActor` (React, Vue) and `createActor` (Solid, Svelte), add Vue `effectScope` support, and skip `slot` reads during Vue and Solid SSR.
