---
"@understudy-build/mini-fsm": minor
---

Streamline machine, actor, framework adapter, and `/verify` ergonomics while keeping plain `_tag` discriminated unions, strict compile-time graph checks, and zero runtime dependencies.

Breaking changes:

- Return `undefined` to refuse a transition in a local or shared handler, the `to` callback of `f.after`, or the `done` or `fail` callback of `f.invoke`. Returning `state` itself is now an accepted same-tag step (`stayed`, or `entered` when matched by `resetOn`) instead of a refusal. Replace `return state` guards with `return` / `return undefined`.
- Import the core with `import * as f from "@understudy-build/mini-fsm"`. Replace state-level `run` with `use: f.effect(start)` and shared subscriptions with `use: f.effects({ session: { from, start } })`. Rename `machine.run` to `machine.effect` and `ScopedRunMap` to `f.ScopedEffectMap`.
- Move state-level `catch` into `use: f.effect({ start, catch: onError })`. Replace `restart` with `resetOn` on each `f.after`, `f.effect` or `f.invoke` that should restart.
- Change `actor.waitFor` to match states by tag (`waitFor("saved")`), tag array (`waitFor(["saved", "failed"])`), or state predicate (`waitFor((s) => ...)`), checking `actor.get()` immediately and resolving with the narrowed state. Move the lower-level `f.StepRecord` waiter to `actor.waitForStep(predicate, { signal? })`.
- Unify React, Vue, and Solid adapter returns with Svelte as objects: `useMachine` / `createMachine` now return `{ state, send, can, actor }` and `useActor` / `createActor` return `{ state, send, can }` (or `{ state, send }` when given a `select` function) instead of positional tuples.

New features:

- Bare-tag ergonomics for payloadless states and outputs: `initial` (and `verify`'s `from`), single-tag or omitted `to` (`paid: {}` marks a final state), static handler targets (`cancel: "idle"`, `to: "idle"`, `done: "saved"`, `fail: "idle"`), handler return values (`() => "idle"`), `emit("saved")`, and `catch: () => "fail"` in `f.effect`.
- Support `key` on `f.effect` and `f.effects`, plus `resetOn` (`"*"`, single event tag, or tag array) on `f.after`, `f.effect`, and `f.invoke` (debouncing identical edits without synthetic revision fields).
- Add an optional `select` argument to `useActor` / `createActor` across React, Vue, Solid, and Svelte with memoized `Object.is` snapshot caching to skip unrelated updates, and stabilize React `can` with `useCallback`.
- Add optional `goal?: (state: S) => boolean` reachability checking to `/verify`, reporting `{ _tag: "stranded", states, initial, stranded }` via reverse BFS over the explored graph once coverage checks pass.
