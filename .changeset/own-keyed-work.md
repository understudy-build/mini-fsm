---
"@understudy-build/mini-fsm": minor
---

Derive concurrent requests, subscriptions, child actors and timers from state with keyed `work`. Separate `internal` messages from public inputs, infer known transition destinations, and add `actor.start()`, `onError` and a synchronous step limit.

Use `manualClock` and `replay` from `/verify` to reproduce schedules, replay recorded steps and compare outputs. Verification explores keyed alarms and stores shortest traces with their steps. Opaque values require a custom verification key.

Breaking changes include versioned persistence, stricter verification keys, bounded synchronous drains and subscriber registration during dispatch. Replace `persist(key, schema, { version })` with `persist(key, { schema, version, migrate })`. Each writer needs its own slot. Incompatible snapshots throw `IncompatibleSnapshot` before starting work. A conflicting save leaves the newer checkpoint intact and reports a conflict.
