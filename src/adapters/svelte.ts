import { createSubscriber } from "svelte/reactivity"

import {
  actor,
  type Actor,
  type ActorArgs,
  type EventInput,
  type Machine,
  type Tagged,
} from "../index.ts"

/**
 * Subscribes Svelte 5 runes to an existing `actor`. Activities run while an effect or template
 * reads `state` or calls `can`, so server rendering never runs them. Read `state` from the object;
 * destructuring it copies one value and loses reactivity.
 */
export const createActor = <S extends Tagged, E extends Tagged>(
  running: Actor<S, E>,
): {
  readonly state: S
  readonly send: (event: EventInput<E>) => void
  readonly can: (event: EventInput<E>) => boolean
} => {
  const track = createSubscriber((update) => running.subscribe(update))
  return {
    get state(): S {
      track()
      return running.get()
    },
    send: running.send,
    can: (event) => {
      track()
      return running.can(event)
    },
  }
}

/**
 * Creates an actor for `fsm` and binds it to Svelte 5 runes.
 */
export const createMachine = <
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = never,
  R = never,
>(
  fsm: Machine<S, E, O, R>,
  ...[options]: ActorArgs<S, E, O, R>
): {
  readonly state: S
  readonly send: (event: EventInput<E>) => void
  readonly can: (event: EventInput<E>) => boolean
} => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return createActor(actor(fsm, ...([options] as unknown as ActorArgs<S, E, O, R>)))
}
