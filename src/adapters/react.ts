import {
  useCallback,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"

import {
  actor,
  type Actor,
  type ActorArgs,
  type Clock,
  type DepsInput,
  type EventInput,
  type InitialInput,
  type OutputHandler,
  type OutputMeta,
  type Slot,
  type StepRecord,
  type Tagged,
} from "../index.ts"
import { dispatchOutput, resolveDeps } from "../internal.ts"
import type { ActorMachine } from "../types.ts"

const makeSelectedReader = <S>(getRaw: () => S, select: (state: S) => unknown): (() => unknown) => {
  let has = false
  let lastRaw: S | undefined
  let lastValue: unknown
  return () => {
    const raw = getRaw()
    if (has && Object.is(raw, lastRaw)) return lastValue
    const next = select(raw)
    if (has && Object.is(lastValue, next)) {
      lastRaw = raw
      return lastValue
    }
    has = true
    lastRaw = raw
    lastValue = next
    return next
  }
}

/**
 * Subscribes a React component to an existing `actor`. The server and hydration render
 * `running.initial` before switching to `running.get()`, so shared persisted actors hydrate
 * without mismatches. Pass an optional `select` function to subscribe only to a derived slice
 * (compared with `Object.is`) and skip unrelated updates.
 */
export function useActor<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = Tagged,
  Public extends E = E,
>(
  running: Actor<S, E, O, Public>,
): {
  readonly state: S
  readonly send: (event: EventInput<Public>) => void
  readonly can: (event: EventInput<Public>) => boolean
}
export function useActor<
  S extends Tagged,
  E extends Tagged,
  Selected,
  O extends Tagged = Tagged,
  Public extends E = E,
>(
  running: Actor<S, E, O, Public>,
  select: (state: S) => Selected,
): {
  readonly state: Selected
  readonly send: (event: EventInput<Public>) => void
}
export function useActor<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = Tagged,
  Public extends E = E,
>(
  running: Actor<S, E, O, Public>,
  select?: (state: S) => unknown,
): {
  readonly state: unknown
  readonly send: (event: EventInput<Public>) => void
  readonly can?: (event: EventInput<Public>) => boolean
} {
  const [getSnapshot, getServerSnapshot] = useMemo(
    () =>
      select
        ? [
            makeSelectedReader(running.get, select),
            makeSelectedReader(() => running.initial, select),
          ]
        : [running.get, () => running.initial],
    [running, select],
  )
  const snapshot = useSyncExternalStore(running.subscribe, getSnapshot, getServerSnapshot)
  const can = useCallback(
    // `can` is only returned when `select` is absent, where `snapshot` is `S`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (event: EventInput<Public>) => running.can(event, snapshot as S),
    [running, snapshot],
  )
  return select
    ? { state: snapshot, send: running.send }
    : { state: snapshot, send: running.send, can }
}

/**
 * Machine, initial state, slot, clock and step limit are fixed on mount.
 * Dependencies and error, step and output callbacks read the latest committed props.
 */
export const useMachine = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  Public extends E = E,
>(
  fsm: ActorMachine<S, E, O, R, Public>,
  ...[options]: ActorArgs<S, E, O, R>
): {
  readonly state: S
  readonly send: (event: EventInput<Public>) => void
  readonly can: (event: EventInput<Public>) => boolean
  readonly actor: Actor<S, E, O, Public>
} => {
  type Opts = {
    readonly initial?: InitialInput<S>
    readonly slot?: Slot<S>
    readonly clock?: Clock
    readonly maxSteps?: number
    readonly onError?: (error: unknown) => void
    readonly deps?: DepsInput<R>
    readonly onStep?: (record: StepRecord<S, E, O>) => void
    readonly onOutput?: OutputHandler<O>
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
      clock: initialOpts?.clock,
      maxSteps: initialOpts?.maxSteps,
      onError: (error: unknown) => {
        const handler = latest.current?.onError
        if (!handler) throw error
        handler(error)
      },
      deps: () => resolveDeps(latest.current?.deps),
      onStep: (record: StepRecord<S, E, O>) => latest.current?.onStep?.(record),
      onOutput: (output: O, meta: OutputMeta) => {
        const handler = latest.current?.onOutput
        if (!handler) throw new Error(`Unhandled output "${output._tag}"`)
        dispatchOutput(handler, output, meta)
      },
    }
    // `ActorArgs` conditional tuple is checked at the public `useMachine` boundary above.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return actor(fsm, ...([actorOpts] as unknown as ActorArgs<S, E, O, R>))
  })
  const { state, send, can } = useActor(running)
  return { state, send, can, actor: running }
}
