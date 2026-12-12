---
"@understudy-build/mini-fsm": minor
---

Redesign core execution semantics, scoped and keyed effects, `/persist`, and `/verify` against a 200-case state machine corpus.

Breaking changes:

- Replace per-invoke `abortOnUnsubscribe: false` with state-level `detached: true` so multi-step detached pipelines and coexisting timers/runs survive unmount cleanly while remaining SSR-safe before activation.
- Make `actor.stop()` terminal (`actor.stopped === true`): halts in-progress listener/output delivery, ignores subsequent `send()` calls, rejects pending and future `waitFor()` promises with `ActorStopped`, and does not restart on later `subscribe()`.
- Separate per-channel re-entry rules: same-tag `after` no longer aborts coexisting `invoke`/`run`, and same-tag `done`/`fail` no longer resets unkeyed deadline `after` timers (use `key` or `restart` when coupled resets are needed).
- Isolate exceptions across sibling listeners, `onOutput` handlers, `slot.save`, and reverse-order abort finalizers before rethrowing, and drain synchronous follow-up events before starting effects on intermediate states.

New features:

- Add sound same-tag field patches (`SameTagPatch`) for non-clique scoped handlers and ordered multi-rule layers `(rule) => [rule(...), ...]` on top-level `on`.
- Add per-state `always` automatic transitions with `ExpandAlways` return narrowing and `StepLimitExceeded` cycle guards.
- Allow per-state `invoke`, `run` (function or `{ start, key?, when?, restart?, catch? }`), and `after` to coexist; add top-level scoped `invoke`, `run`, and `after` with `when`, `key`, `restart`, and dynamic `items` keyed fan-out reconciliation.
- Add absolute deadline timers (`at`), dynamic delay/deadline rescheduling, overdue clamping, injectable `Clock`, headless `start` / `actor.start()`, `AbortSignal`-linked supervision (`signal`), `onError` routing, `machine.step`, and `actor.send()` returning `SendResult`.
- Upgrade `/persist` to write validated `result.value` and add `encode` (`skip` / `clear`), `migrate`, `ttl` / `now`, `onSaveError`, and `removeCorrupt`.
- Upgrade `/verify` to explore `always`, scoped and `items` `invoke`/`after`, state- and item-dependent `invokes` callbacks, `eventually` liveness (`AG EF P`), tag-escape `stuck` detection, and error capture as `broken`.
