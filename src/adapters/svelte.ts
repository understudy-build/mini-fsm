import { createSubscriber } from "svelte/reactivity"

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
 * Subscribes Svelte 5 runes to an existing `actor`. Activities run while an effect or template
 * reads `state` or calls `can`, so server rendering never runs them. Read `state` from the object;
 * destructuring it copies one value and loses reactivity.
 */
export const createActor = <S extends Tagged, E extends Tagged, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
): {
  readonly state: S
  readonly send: (event: EventInput<E>) => SendResult<S, O>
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
  ...args: ActorArgs<S, E, O, R>
): {
  readonly state: S
  readonly send: (event: EventInput<E>) => SendResult<S, O>
  readonly can: (event: EventInput<E>) => boolean
  readonly actor: Actor<S, E, O>
} => {
  const running = actor(fsm, ...args)
  // Preserve `get state()` from `createActor` (spreading would eagerly read the getter).
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.defineProperty(createActor(running), "actor", {
    value: running,
    enumerable: true,
  }) as {
    readonly state: S
    readonly send: (event: EventInput<E>) => SendResult<S, O>
    readonly can: (event: EventInput<E>) => boolean
    readonly actor: Actor<S, E, O>
  }
}
