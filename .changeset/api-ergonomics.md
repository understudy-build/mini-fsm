---
"@understudy-build/mini-fsm": minor
---

Return `undefined` to refuse a transition. Returning the current state now accepts the event and can restart an activity. Replace `return state` guards with a bare `return` in local and shared handlers, timer targets and invoke completion handlers.

**Other breaking changes**

- With `import * as f from "@understudy-build/mini-fsm"`, replace state-level `run` with `use: f.effect(start)` and shared `run` with `use: f.effects({ session: { from, start } })`. Rename `machine.run` to `machine.effect` and `f.ScopedRunMap` to `f.ScopedEffectMap`.
- Move state-level `catch` into `use: f.effect({ start, catch: onError })`. Replace `restart` with `resetOn` on each timer, effect or invoke that should restart. Pass an event tag, a tag array or `"*"`. Use `key` on state or shared effects to restart when the key changes.
- Use `actor.waitForStep(predicate)` for the next matching step record. `actor.waitFor` checks the current state first and resolves with the narrowed state. Pass a tag, a tag array or a state predicate.
- React, Vue and Solid now return objects like Svelte. Destructure `{ state, send, can, actor }` from `useMachine` or `createMachine` and `{ state, send, can }` from `useActor` or `createActor`. With a `select` function, the latter return `{ state, send }` and skip updates when `Object.is` reports the same selection.

Use bare tags for payloadless initial states, handler results, outputs and the `from` option in `/verify`. A single destination can use `to: "paid"`. Omit `to` for final states, as in `paid: {}`.

Pass a `goal` predicate to `/verify` to get a `stranded` report listing snapshots with no path to the goal.
