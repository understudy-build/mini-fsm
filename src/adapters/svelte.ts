import { createSubscriber } from "svelte/reactivity"

import { createActor as bind } from "../actor.ts"
import { type Actor, type ActorArgs, type EventInput, type Tagged } from "../index.ts"
import type { ActorMachine } from "../types.ts"

/**
 * Subscribes Svelte 5 runes to an existing `actor`. Activities run while an effect or template
 * reads `state` or calls `can`, so server rendering never runs them. Read `state` from the object;
 * destructuring it copies one value and loses reactivity. Pass an optional `select` function to
 * subscribe only to a derived slice (compared with `Object.is`).
 */
export function createActor<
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
  readonly state: Selected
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
  readonly state: unknown
  readonly send: (event: EventInput<Public>) => void
  readonly can?: (event: EventInput<Public>) => boolean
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
  const running = bind<S, E, O, R, Public>(fsm, { ...options, restore: "subscribe" })
  // Preserve `get state()` from `createActor` (spreading would eagerly read the getter).
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.defineProperty(createActor(running), "actor", {
    value: running,
    enumerable: true,
  }) as {
    readonly state: S
    readonly send: (event: EventInput<Public>) => void
    readonly can: (event: EventInput<Public>) => boolean
    readonly actor: Actor<S, E, O, Public>
  }
}
