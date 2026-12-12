import { useInsertionEffect, useRef, useState, useSyncExternalStore } from "react"

import {
  actor,
  type Actor,
  type ActorArgs,
  type Clock,
  type DepsInput,
  type EventInput,
  type InitialInput,
  type Machine,
  type OutputHandler,
  type OutputMeta,
  type SendResult,
  type Slot,
  type StepRecord,
  type Tagged,
} from "../index.ts"
import { dispatchOutput, resolveDeps } from "../internal.ts"

/**
 * Subscribes a React component to an existing `actor`. The server and hydration render
 * `running.initial` before switching to `running.get()`, so shared persisted actors hydrate
 * without mismatches.
 */
export const useActor = <S extends Tagged, E extends Tagged, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
): readonly [S, (event: EventInput<E>) => SendResult<S, O>, (event: EventInput<E>) => boolean] => {
  const state = useSyncExternalStore(running.subscribe, running.get, () => running.initial)
  return [state, running.send, (event) => running.can(event, state)] as const
}

/**
 * `fsm`, `initial`, `slot`, `clock`, `start`, and `signal` are read once on mount, like `useState`.
 * Each step, `deps`, `onOutput`, `onStep`, and `onError` reads the latest render's values, so
 * inline handlers and dependencies stay fresh without `useCallback` or `useMemo`.
 */
export const useMachine = <S extends Tagged, E extends Tagged, O extends Tagged = never, R = never>(
  fsm: Machine<S, E, O, R>,
  ...[options]: ActorArgs<S, E, O, R>
): readonly [
  S,
  (event: EventInput<E>) => SendResult<S, O>,
  (event: EventInput<E>) => boolean,
  Actor<S, E, O>,
] => {
  type Opts = {
    readonly initial?: InitialInput<S>
    readonly slot?: Slot<S>
    readonly start?: boolean
    readonly signal?: AbortSignal
    readonly clock?: Clock
    readonly deps?: DepsInput<R>
    readonly onStep?: (record: StepRecord<S, E, O>) => void
    readonly onOutput?: OutputHandler<O>
    readonly onError?: (error: unknown) => void
  }
  const latest = useRef<Opts | undefined>(options)
  // Runs before every layout effect, so a child's layout effect that sends reaches the new callbacks.
  useInsertionEffect(() => {
    latest.current = options
  })
  const [running] = useState(() => {
    const initialOpts: Opts | undefined = options
    const actorOpts = {
      initial: initialOpts?.initial,
      slot: initialOpts?.slot,
      start: initialOpts?.start,
      signal: initialOpts?.signal,
      clock: initialOpts?.clock,
      deps: () => resolveDeps(latest.current?.deps),
      onStep: (record: StepRecord<S, E, O>) => latest.current?.onStep?.(record),
      onOutput: (output: O, meta: OutputMeta) => {
        const handler = latest.current?.onOutput
        if (!handler) throw new Error(`Unhandled output "${output._tag}"`)
        dispatchOutput(handler, output, meta)
      },
      onError: (error: unknown) => {
        const handler = latest.current?.onError
        if (handler) {
          handler(error)
          return
        }
        queueMicrotask(() => {
          throw error
        })
      },
    }
    // `ActorArgs` conditional tuple is checked at the public `useMachine` boundary above.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return actor(fsm, ...([actorOpts] as unknown as ActorArgs<S, E, O, R>))
  })
  const [state, send, can] = useActor(running)
  return [state, send, can, running] as const
}
