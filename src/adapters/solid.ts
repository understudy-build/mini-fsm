import { isServer } from "@solidjs/web"
import { createSignal, isHydrating, onSettled, type Accessor } from "solid-js"

import {
  actor,
  type Actor,
  type ActorArgs,
  type EventInput,
  type Machine,
  type SendResult,
  type Tagged,
} from "../index.ts"

/**
 * Subscribes a Solid computation to an existing `actor`. Activities start once the component
 * settles in the browser, so server rendering never runs them. `can` reads `state`, so any
 * computation calling it tracks the actor.
 */
export const createActor = <S extends Tagged, E extends Tagged, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
): readonly [
  Accessor<S>,
  (event: EventInput<E>) => SendResult<S, O>,
  (event: EventInput<E>) => boolean,
] => {
  const [state, set] = createSignal(
    // Solid's overloads cannot rule out a function for a generic `S`; states are plain tagged objects.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (isServer || isHydrating() ? running.initial : running.get()) as Exclude<S, Function>,
  )
  onSettled(() => running.subscribe((next) => set(() => next)))
  return [state, running.send, (event) => running.can(event, state())] as const
}

/**
 * Creates an actor for `fsm` and binds it to Solid. On the server, `slot` and `start` are skipped
 * so storage and effects never run during SSR.
 */
export const createMachine = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
>(
  fsm: Machine<S, E, O, R>,
  ...[options]: ActorArgs<S, E, O, R>
): readonly [
  Accessor<S>,
  (event: EventInput<E>) => SendResult<S, O>,
  (event: EventInput<E>) => boolean,
  Actor<S, E, O>,
] => {
  const resolved = isServer && options ? { ...options, slot: undefined, start: false } : options
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const running = actor(fsm, ...([resolved] as unknown as ActorArgs<S, E, O, R>))
  const [state, send, can] = createActor(running)
  return [state, send, can, running] as const
}
