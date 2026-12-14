---
"@understudy-build/mini-fsm": minor
---

Declare activities in `use` so bundlers can drop unused requests, timers, subscriptions and keyed work independently. The event-driven core measures 2,730 bytes after Rolldown minification and gzip compression.

```diff
 import * as f from "@understudy-build/mini-fsm"

-  invoke: (task) => task({ run, done, fail }),
-  after: { ms: 10_000, to: "expired" },
+  use: [f.invoke({ run, done, fail }), f.after(10_000, "expired")],
```

A single activity needs no array, as in `use: f.after(10_000, "expired")`. Pass the request configuration directly to `f.invoke`. The `InvokeBuilder` type is gone.

For parallel work, declare `use: f.work((state, { run, task, after }) => …)` on the machine. The actor keeps unchanged jobs running and cancels removed jobs. It drops late and already queued messages from cancelled jobs, even if a replacement reuses the key. Inspect keyed timers with `machine.alarms(state)`.

**Breaking changes**

- `machine.transition()` narrows known handler results. Remove unreachable branches. Declare worker messages under `internal` to exclude them from public `send` and `can` calls in TypeScript.
- `actor.stop()` permanently cancels work and rejects pending and future `waitFor()` and `waitForStep()` calls with `f.ActorStopped`. Later subscriptions receive the final snapshot once. Unsubscribe to pause or create a new actor to restart.
- Replace invoke-level `abortOnUnsubscribe: false` with `detached: true` on the state. Once active, all work survives the last unsubscribe through consecutive detached states. Use `actor.start()` to run without subscribers until stopped.
- Sends during startup now queue. A failing observer or cleanup no longer skips its siblings. Multiple synchronous failures throw `AggregateError`. Handle background failures with `onError`. Synchronous chains exceeding `maxSteps` (default 10,000) throw `f.StepLimit`.
- In `/persist`, replace `persist(key, schema, { version })` with `persist(key, { schema, version })`. The two-argument `persist(key, schema)` still works. Provide `migrate` or handle `IncompatibleSnapshot` when versions differ. Return `skip` or `clear` from `encode` to keep or remove a checkpoint.
- Use one slot per writer. If the stored bytes changed since the last load or save, the slot skips the write and reports `conflict` through `onDiscard`.
- React and Svelte skip storage during server rendering and restore on first subscription or an earlier `start()`, `send()` or `waitFor()`.
- In `/verify`, trace entries in `broken` reports include `step`. Supply a custom `key` for opaque values. Exploration exceptions now produce a `broken` report with the original error. `stuck` includes non-final tags trapped in same-tag loops.

Use `manualClock` and `replay` from `/verify` to reproduce schedules and compare outputs. Each `eventually` check asks whether every reachable snapshot has at least one path to its goal.
