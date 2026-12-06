import { useInsertionEffect, useRef, useState, useSyncExternalStore } from "react"

import {
  actor,
  type Actor,
  type ActorArgs,
  type Machine,
  type Slot,
  type StepRecord,
  type Tagged,
} from "../index.ts"

/**
 * Subscribes a React component to an existing `actor`. The server and hydration render
 * `running.initial` before switching to `running.get()`, so shared persisted actors hydrate
 * without mismatches.
 */
export const useActor = <S extends Tagged, E extends Tagged>(
  running: Actor<S, E>,
): readonly [S, (event: E) => void, (event: E) => boolean] => {
  const state = useSyncExternalStore(running.subscribe, running.get, () => running.initial)
  return [state, running.send, (event) => running.can(event, state)] as const
}

/**
 * `initial` and `slot` are read once, like `useState`. Each step, `onOutput`, `onStep`, and new
 * `run` activity goes through the latest render's `machine` and callbacks, so inline `onOutput`
 * callbacks and `useMemo` factory machines stay fresh without resetting state.
 */
export const useMachine = <S extends Tagged, E extends Tagged, O = never>(
  fsm: Machine<S, E, O>,
  ...[options]: ActorArgs<S, E, O>
): readonly [S, (event: E) => void, (event: E) => boolean] => {
  type Opts = {
    readonly initial?: S
    readonly slot?: Slot<S>
    readonly onStep?: (record: StepRecord<S, E, O>) => void
    readonly onOutput?: (output: O) => void
  }
  const latest = useRef<{ readonly fsm: Machine<S, E, O>; readonly opts: Opts | undefined }>({
    fsm,
    opts: options,
  })
  // Runs before every layout effect, so a child's layout effect that sends reaches the new machine.
  useInsertionEffect(() => {
    latest.current = { fsm, opts: options }
  })
  const [running] = useState(() => {
    const forwarded: Machine<S, E, O> = {
      initial: fsm.initial,
      graph: fsm.graph,
      transition: (state, event) => latest.current.fsm.transition(state, event),
      can: (state, event) => latest.current.fsm.can(state, event),
      run: (state, scope) => latest.current.fsm.run(state, scope),
    }
    const actorOpts = {
      ...(options?.initial !== undefined ? { initial: options.initial } : {}),
      ...(options?.slot !== undefined ? { slot: options.slot } : {}),
      onStep: (record: StepRecord<S, E, O>) => latest.current.opts?.onStep?.(record),
      onOutput: (output: O) => latest.current.opts?.onOutput?.(output),
    }
    // `ActorArgs` conditional tuple is checked at the public `useMachine` boundary above.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return actor(forwarded, ...([actorOpts] as unknown as ActorArgs<S, E, O>))
  })
  return useActor(running)
}
