import { isServer } from "@solidjs/web"
import { createSignal, isHydrating, onSettled, type Accessor } from "solid-js"

import { actor, type Actor, type ActorArgs, type EventInput, type Tagged } from "../index.ts"
import type { ActorMachine } from "../types.ts"

/**
 * Subscribes a Solid computation to an existing `actor`. Activities start once the component
 * settles in the browser, so server rendering never runs them. `can` reads `state`, so any
 * computation calling it tracks the actor. Pass an optional `select` function to subscribe only
 * to a derived slice (compared with `Object.is`).
 */
export function createActor<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = Tagged,
  Public extends E = E,
>(
  running: Actor<S, E, O, Public>,
): {
  readonly state: Accessor<S>
  readonly send: (event: EventInput<Public>) => void
  readonly can: (event: EventInput<Public>) => boolean
}
export function createActor<
  S extends Tagged,
  E extends Tagged,
  Selected,
  O extends Tagged = Tagged,
  Public extends E = E,
>(
  running: Actor<S, E, O, Public>,
  select: (state: S) => Selected,
): {
  readonly state: Accessor<Selected>
  readonly send: (event: EventInput<Public>) => void
}
export function createActor<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = Tagged,
  Public extends E = E,
>(
  running: Actor<S, E, O, Public>,
  select?: (state: S) => unknown,
): {
  readonly state: Accessor<unknown>
  readonly send: (event: EventInput<Public>) => void
  readonly can?: (event: EventInput<Public>) => boolean
} {
  let lastRaw = isServer || isHydrating() ? running.initial : running.get()
  let lastValue: unknown = select ? select(lastRaw) : lastRaw
  const [state, set] = createSignal(lastValue)
  onSettled(() =>
    running.subscribe((next) => {
      if (Object.is(next, lastRaw)) return
      lastRaw = next
      const value = select ? select(next) : next
      if (!Object.is(value, lastValue)) {
        lastValue = value
        set(() => value)
      }
    }),
  )
  if (select) {
    return { state, send: running.send }
  }
  return {
    state,
    send: running.send,
    // `can` is only returned when `select` is absent, where `state()` is `S`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    can: (event) => running.can(event, state() as S),
  }
}

/**
 * Creates an actor for `fsm` and binds it to Solid. On the server, `slot` is skipped so storage
 * is never read during SSR.
 */
export const createMachine = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
  Public extends E = E,
>(
  fsm: ActorMachine<S, E, O, R, Public>,
  ...[options]: ActorArgs<S, E, O, R>
): {
  readonly state: Accessor<S>
  readonly send: (event: EventInput<Public>) => void
  readonly can: (event: EventInput<Public>) => boolean
  readonly actor: Actor<S, E, O, Public>
} => {
  const resolved = isServer && options?.slot ? { ...options, slot: undefined } : options
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const running = actor(fsm, ...([resolved] as unknown as ActorArgs<S, E, O, R>))
  const { state, send, can } = createActor(running)
  return { state, send, can, actor: running }
}
