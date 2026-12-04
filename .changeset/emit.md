---
"@understudy-build/mini-fsm": minor
---

The handler's third argument is now `emit`: `(state, event, emit) =>`. It works as `after` did: it queues an output, `transition` collects it into `step.outputs`, and only the actor runs it. The new name matches the `outputs` it fills.

Breaking changes:

- The `After` type is now `Emit`.
- Calling `emit` once its handler has returned throws ``"`emit` was called once its handler returned"``.
