---
"@understudy-build/mini-fsm": minor
---

Streamline machine, actor, framework adapter, and `/verify` ergonomics while keeping plain `_tag` discriminated unions, strict compile-time graph checks, and zero runtime dependencies.

Breaking changes:

- Uniform refusal via `undefined` (bare `return`) across `states.*.on`, scoped `on.handle`, `after.to`, `invoke.done`, and `invoke.fail`. Returning `state` itself is now an accepted same-tag step (`stayed`, or `entered` when matched by `resetOn`) instead of a refusal. Replace `return state` guards with `return` / `return undefined`.
- Rename ongoing multi-event activities from `run` to `effect` (`machine.run` -> `machine.effect`, `ScopedRunMap` -> `ScopedEffectMap`). Per-state `effect` accepts a function shorthand or `{ start, catch?, key?, resetOn? }`, matching top-level scoped `effect: { [name]: { from, start, catch?, key? } }` on the `start` callback name.
- Remove node-level `restart` and `catch`. Move `catch` inside per-state `effect: { start, catch }`, and replace `restart: [...]` with per-primitive `resetOn` (`"*"`, single event tag, or array) on `after`, `effect`, and `invoke`.
- Change `actor.waitFor` to match states by tag (`waitFor("saved")`), tag array (`waitFor(["saved", "failed"])`), or state predicate (`waitFor((s) => ...)`), checking `actor.get()` immediately and resolving with the narrowed state. Move the lower-level `StepRecord` waiter to `actor.waitForStep(predicate, { signal? })`.
- Unify React, Vue, and Solid adapter returns with Svelte as objects: `useMachine` / `createMachine` now return `{ state, send, can, actor }` and `useActor` / `createActor` return `{ state, send, can }` (or `{ state, send }` when given a `select` function) instead of positional tuples.

New features:

- Bare-tag ergonomics for payloadless states and outputs: `initial` (and `verify`'s `from`), single-tag or omitted `to` (`paid: {}` marks a final state), static handler targets (`cancel: "idle"`, `to: "idle"`, `done: "saved"`, `fail: "idle"`), handler return values (`() => "idle"`), `emit("saved")`, and `effect.catch: () => "fail"`.
- Support `key` on per-state and top-level scoped `effect` activities, plus `resetOn` (`"*"`, single event tag, or tag array) on `after`, `effect`, and `invoke` (debouncing identical edits without synthetic revision fields).
- Add an optional `select` argument to `useActor` / `createActor` across React, Vue, Solid, and Svelte with memoized `Object.is` snapshot caching to skip unrelated updates, and stabilize React `can` with `useCallback`.
- Add optional `goal?: (state: S) => boolean` reachability checking to `/verify`, reporting `{ _tag: "stranded", states, initial, stranded }` via reverse BFS over the explored graph once coverage checks pass.
