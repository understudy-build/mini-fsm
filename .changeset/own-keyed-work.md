---
"@understudy-build/mini-fsm": minor
---

Derive concurrent requests, subscriptions, child actors and timers from state with keyed `work`. Separate `internal` messages from public inputs. Add `actor.start()`, `onError` and a synchronous step limit.

Use `manualClock` and `replay` from `/verify` to reproduce schedules and compare outputs. Check whether each reachable snapshot has a path to an `eventually` goal. Verification flags trapped same-tag loops in `stuck` and returns exploration errors in `broken` reports.

Breaking changes

- Import `machine` from `@understudy-build/mini-fsm/work` for `invoke`, `effect`, `after`, `detached` or keyed `work`. The default import path keeps the event-driven core under 3 kB gzipped. Both paths export the same `actor`.
- `transition()` narrows the possible results of known handlers. Remove impossible branches.
- `actor.stop()` is terminal. A later subscription receives the final snapshot once. Unsubscribe to pause or create a fresh actor to restart. Pending and future `waitFor()` and `waitForStep()` calls reject with `ActorStopped`.
- Replace invoke-level `abortOnUnsubscribe: false` with state-level `detached: true`. All work in a detached state survives unmount, including chains of detached states.
- Synchronous sends queue during startup. Observer failures no longer skip sibling callbacks. Multiple failures throw `AggregateError`. A `StepLimit` bounds synchronous chains, and subscribers added mid-step receive one initial snapshot.
- Replace `persist(key, schema, { version })` with `persist(key, { schema, version, migrate?, encode? })`. Each writer needs its own slot. Incompatible snapshots throw `IncompatibleSnapshot`. Return `skip` or `clear` from `encode` to preserve or remove a checkpoint. React and Svelte defer slot access until activation.
- Verification traces include `step`. Supply a custom key for opaque values.
