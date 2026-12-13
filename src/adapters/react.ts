import { useCallback, useInsertionEffect, useRef, useState, useSyncExternalStore } from "react"

import {
  actor,
  type Actor,
  type ActorArgs,
  type DepsInput,
  type EventInput,
  type InitialInput,
  type Machine,
  type OutputHandler,
  type OutputMeta,
  type Slot,
  type StepRecord,
  type Tagged,
} from "../index.ts"
import { dispatchOutput, resolveDeps } from "../internal.ts"

type SnapshotCache<S> = {
  readonly raw: S
  readonly select: (state: S) => unknown
  readonly value: unknown
}

const readSelected = <S>(
  cache: { current: SnapshotCache<S> | undefined },
  raw: S,
  select: (state: S) => unknown,
): unknown => {
  const prev = cache.current
  if (prev && Object.is(prev.raw, raw) && Object.is(prev.select, select)) {
    return prev.value
  }
  const next = select(raw)
  if (prev && Object.is(prev.value, next)) {
    cache.current = { raw, select, value: prev.value }
    return prev.value
  }
  cache.current = { raw, select, value: next }
  return next
}

/**
 * Subscribes a React component to an existing `actor`. The server and hydration render
 * `running.initial` before switching to `running.get()`, so shared persisted actors hydrate
 * without mismatches. Pass an optional `select` function to subscribe only to a derived slice
 * (compared with `Object.is`) and skip unrelated updates.
 */
export function useActor<S extends Tagged, E extends Tagged, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
): {
  readonly state: S
  readonly send: (event: EventInput<E>) => void
  readonly can: (event: EventInput<E>) => boolean
}
export function useActor<S extends Tagged, E extends Tagged, Selected, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
  select: (state: S) => Selected,
): {
  readonly state: Selected
  readonly send: (event: EventInput<E>) => void
}
export function useActor<S extends Tagged, E extends Tagged, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
  select?: (state: S) => unknown,
): {
  readonly state: unknown
  readonly send: (event: EventInput<E>) => void
  readonly can?: (event: EventInput<E>) => boolean
} {
  const clientCache = useRef<SnapshotCache<S> | undefined>(undefined)
  const serverCache = useRef<SnapshotCache<S> | undefined>(undefined)
  const getSnapshot = select ? () => readSelected(clientCache, running.get(), select) : running.get
  const getServerSnapshot = select
    ? () => readSelected(serverCache, running.initial, select)
    : () => running.initial
  const snapshot = useSyncExternalStore(running.subscribe, getSnapshot, getServerSnapshot)
  const can = useCallback(
    // `can` is only returned when `select` is absent, where `snapshot` is `S`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (event: EventInput<E>) => running.can(event, snapshot as S),
    [running, snapshot],
  )
  return select
    ? { state: snapshot, send: running.send }
    : { state: snapshot, send: running.send, can }
}

/**
 * `fsm`, `initial`, and `slot` are read once on mount, like `useState`. Each step, `deps`,
 * `onOutput`, and `onStep` reads the latest render's values, so inline handlers and dependencies
 * stay fresh without `useCallback` or `useMemo`.
 */
export const useMachine = <S extends Tagged, E extends Tagged, O extends Tagged = never, R = never>(
  fsm: Machine<S, E, O, R>,
  ...[options]: ActorArgs<S, E, O, R>
): {
  readonly state: S
  readonly send: (event: EventInput<E>) => void
  readonly can: (event: EventInput<E>) => boolean
  readonly actor: Actor<S, E, O>
} => {
  type Opts = {
    readonly initial?: InitialInput<S>
    readonly slot?: Slot<S>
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
