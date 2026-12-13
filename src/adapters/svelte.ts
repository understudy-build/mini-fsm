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
 * destructuring it copies one value and loses reactivity. Pass an optional `select` function to
 * subscribe only to a derived slice (compared with `Object.is`).
 */
export function createActor<S extends Tagged, E extends Tagged, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
): {
  readonly state: S
  readonly send: (event: EventInput<E>) => void
  readonly can: (event: EventInput<E>) => boolean
}
export function createActor<
  S extends Tagged,
  E extends Tagged,
  Selected,
  O extends Tagged = Tagged,
>(
  running: Actor<S, E, O>,
  select: (state: S) => Selected,
): {
  readonly state: Selected
  readonly send: (event: EventInput<E>) => void
}
export function createActor<S extends Tagged, E extends Tagged, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
  select?: (state: S) => unknown,
): {
  readonly state: unknown
  readonly send: (event: EventInput<E>) => void
  readonly can?: (event: EventInput<E>) => boolean
} {
  if (select) {
    let cachedRaw = running.get()
    let cachedValue = select(cachedRaw)
    const read = (): unknown => {
      const raw = running.get()
      if (!Object.is(raw, cachedRaw)) {
        cachedRaw = raw
        cachedValue = select(raw)
      }
      return cachedValue
    }
    const track = createSubscriber((update) =>
      running.subscribe((next) => {
        if (Object.is(next, cachedRaw)) return
        cachedRaw = next
        const selected = select(next)
        if (!Object.is(selected, cachedValue)) {
          cachedValue = selected
          update()
        }
      }),
    )
    return {
      get state(): unknown {
        track()
        return read()
      },
      send: running.send,
    }
  }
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
  readonly send: (event: EventInput<E>) => void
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
    readonly send: (event: EventInput<E>) => void
    readonly can: (event: EventInput<E>) => boolean
    readonly actor: Actor<S, E, O>
  }
}
