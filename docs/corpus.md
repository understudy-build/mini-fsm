# What the corpus changed

Run `pnpm test:corpus` to exercise 62 named schedules from 18 of the 200 cases in _Implicit state machines_. The tests are self-contained. They encode the inputs, completion order and relevant observations from the Markdown cases. They do not execute the applications or require the corpus checkout. Some tests group related schedules, and others check extra failure paths. The test count and schedule count differ.

The [dispatch examples](../tests/corpus/dispatch.test.ts) use the core. Machines with requests, timers or subscriptions declare [activities](../README.md#which-kind-of-work-fits) in `use`. Both use the same actor.

## Who owns the callback?

A dashboard shows games A and B. Remove B, put it back, then deliver an old score for B. Looking up B in the current state finds the right game and the wrong stream.

A hand-written registry can handle all three scoreboard schedules. Give each stream a fresh entry, check that the entry is still current before accepting a score, remove it before calling close, and dispose late handles. Both that implementation and the [dashboard machine](../tests/corpus/ownership.test.ts) kept A live, stopped both B streams and ignored the obsolete score in the comparison. With `import * as f from "@understudy-build/mini-fsm"`, the machine owns the subscriptions through one `f.work` declaration.

```ts
use: f.work(({ boards }, { run }) => {
  for (const { game } of boards) {
    run(game, ({ deps, send }) => deps.watch(game, (score) => send({ _tag: "score", game, score })))
  }
})
```

The actor compares the complete set on each active commit. That costs a pass over the declared jobs. A hand-written registry can process a single incremental update more cheaply if the source already delivers exact additions and removals. For one state-bound request, use `f.invoke` to avoid declaring the reply events.

Keys identify attempts. Use a game ID for a stream that survives score changes. Use a revision for a particular export or autosave. For an exclusive device that must finish closing before the next open, wait in a releasing state. Cancellation only revokes the right to publish to this actor. A remote write may have committed.

## Cases and intentional differences

Paths in the first column are relative to the supplied corpus. Links open the runnable scenarios.

| Case                                                                 | Schedules | What the test checks                                                                                                                                           |
| -------------------------------------------------------------------- | --------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [communications/outbox](../tests/corpus/outbox.test.ts)              |         4 | Independent undo deadlines, keyboard undo, unload warning, ordered posting, late draft restoration and duplicate suppression.                                  |
| [original/events/lanes](../tests/corpus/outbox.test.ts)              |         3 | Different accounts progress together. A rejection releases its own queue. Deriving work from the current head removes the stale eviction timer.                |
| [autosave/new-document](../tests/corpus/autosave.test.ts)            |         3 | Serialize overlapping creates. Each later write uses the ID returned by the first create, even if its debounce already elapsed.                                |
| [autosave/queued-document](../tests/corpus/autosave.test.ts)         |         3 | Save A, B and C in order. Visibility now belongs to the same revision as text. Flush consumes the pending debounce.                                            |
| [autosave/branding](../tests/corpus/autosave.test.ts)                |         3 | Exclude a second choice until refresh, roll back on failure, and let an active write finish after unmount without a toast.                                     |
| [communications/typing](../tests/corpus/typing.test.tsx)             |         4 | A rendered React editor announces once per burst, handles rejection and sends one stop on unmount. Programmatic edits stay silent.                             |
| [widget/typing](../tests/corpus/typing.test.tsx)                     |         4 | Renew human activity independently of automated activity. Scrolling up suppresses auto-scroll.                                                                 |
| [original/hierarchy/exam](../tests/corpus/deadlines.test.ts)         |         3 | Section and exam deadlines span nested screens. Instructions no longer grant extra listening time.                                                             |
| [original/time/auction](../tests/corpus/deadlines.test.ts)           |         3 | Replace the deadline on extension and recover remaining time on reload. Reject ties and bids at the deadline independently of callback order.                  |
| [original/supervision/watchers](../tests/corpus/ownership.test.ts)   |         3 | Keep unchanged streams. Neither a late close nor a stale score can affect the replacement.                                                                     |
| [original/events/readers](../tests/corpus/ownership.test.ts)         |         3 | Share the download until the last reader leaves. An earlier rejection cannot evict a new request.                                                              |
| [original/supervision/extensions](../tests/corpus/ownership.test.ts) |         3 | Child actors own independent retry budgets. Disabling an extension now cancels its pending restart.                                                            |
| [original/events/subscribers](../tests/corpus/dispatch.test.ts)      |         4 | Queue nested sends. Removed listeners miss the update. New ones get one snapshot. A throwing listener no longer skips siblings.                                |
| [original/semantics/layout](../tests/corpus/dispatch.test.ts)        |         3 | Wide and narrow headers stabilize. A bounded drain interrupts the oscillating case after four measurements and accepts the next resize.                        |
| [original/coordination/barrier](../tests/corpus/verify.test.ts)      |         4 | Reproduce an early join on duplicate delivery. Replay its shortest failing trace against a distinct-page join, then verify the corrected model over 81 states. |
| [original/semantics/quote](../tests/corpus/verify.test.ts)           |         4 | Try both orders at the deadline. The first accepted result determines the receipt. Replay checks for a changed amount without printing twice.                  |
| [original/durability/units](../tests/persist/durability.test.ts)     |         4 | Convert seconds to milliseconds once and reject an unsupported downgrade.                                                                                      |
| [original/durability/upgrade](../tests/persist/durability.test.ts)   |         4 | Migrate step indices to named stages. Require the added review and protect the new checkpoint from old writers.                                                |

These models isolate the decisions in each schedule. For example, the autosave model uses text and visibility as its draft, and the extension host injects a process launcher. Use the actor with a manual clock for timing and cancellation. Pure verification explores the supplied inputs, including explicitly sampled worker messages. It cannot establish network delivery, remote deduplication or atomic writes across processes.
