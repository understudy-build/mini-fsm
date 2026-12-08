import { useInsertionEffect, useRef, useState, useSyncExternalStore } from "react"

import {
  actor,
  type Actor,
  type ActorArgs,
  type DepsInput,
  type EventInput,
  type InitialInput,
  type Machine,
  type OutputHandler,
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
): readonly [S, (event: EventInput<E>) => void, (event: EventInput<E>) => boolean] => {
  const state = useSyncExternalStore(running.subscribe, running.get, () => running.initial)
  return [state, running.send, (event) => running.can(event, state)] as const
}

/**
 * `initial` and `slot` are read once, like `useState`. Each step, `deps`, `onOutput`, and `onStep`
 * reads the latest render's values, so inline handlers and dependencies stay fresh without
 * `useCallback` or `useMemo`.
 */
export const useMachine = <S extends Tagged, E extends Tagged, O extends Tagged = never, R = never>(
  fsm: Machine<S, E, O, R>,
  ...[options]: ActorArgs<S, E, O, R>
): readonly [S, (event: EventInput<E>) => void, (event: EventInput<E>) => boolean] => {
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
      ...(initialOpts?.initial !== undefined ? { initial: initialOpts.initial } : {}),
      ...(initialOpts?.slot !== undefined ? { slot: initialOpts.slot } : {}),
      ...(initialOpts?.deps !== undefined
        ? {
            deps: () => {
              const current = latest.current?.deps
              // `deps` is always provided when `R` is declared; function form is a `() => R` getter.
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion
              return (typeof current === "function" ? (current as () => R)() : current) as R
            },
          }
        : {}),
      onStep: (record: StepRecord<S, E, O>) => latest.current?.onStep?.(record),
      ...(initialOpts?.onOutput !== undefined
        ? {
            onOutput: (output: O) => {
              const handler = latest.current?.onOutput
              if (!handler) return
              if (typeof handler === "function") {
                handler(output)
              } else {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                const map = handler as unknown as Readonly<
                  Record<string, ((value: O) => void) | undefined>
                >
                map[output._tag]?.(output)
              }
            },
          }
        : {}),
    }
    // `ActorArgs` conditional tuple is checked at the public `useMachine` boundary above.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return actor(fsm, ...([actorOpts] as unknown as ActorArgs<S, E, O, R>))
  })
  return useActor(running)
}
