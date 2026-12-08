---
"@understudy-build/mini-fsm": minor
---

Add declared runtime dependencies (`deps`), single-shot `invoke`, declarative `after` timers, scoped top-level `on` handlers, exhaustive `onOutput` maps, `match` / `matches`, bare event string shorthand, lazy `initial`, and updated `/verify` exploration (#17).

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
