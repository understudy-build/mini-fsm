import {
  getCurrentInstance,
  getCurrentScope,
  inject,
  onBeforeUnmount,
  onMounted,
  onScopeDispose,
  shallowRef,
  ssrContextKey,
  type ShallowRef,
} from "vue"

import { actor, type Actor, type ActorArgs, type EventInput, type Tagged } from "../index.ts"
import type { ActorMachine } from "../types.ts"

/**
 * Subscribes a Vue component or `effectScope` (such as a Pinia store) to an existing `actor`.
 * Inside a component, activities start on mount and server/hydration render `running.initial`
 * before moving to `running.get()`. Inside an `effectScope` without a component instance,
 * subscription runs immediately and cleans up on scope disposal. Pass an optional `select`
 * function to subscribe only to a derived slice (compared with `Object.is`).
 */
export function useActor<
  S extends Tagged,
  E extends Tagged,
  O extends Tagged = Tagged,
  Public extends E = E,
>(
  running: Actor<S, E, O, Public>,
): {
  readonly state: Readonly<ShallowRef<S>>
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
  readonly state: Readonly<ShallowRef<Selected>>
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
  readonly state: Readonly<ShallowRef<unknown>>
  readonly send: (event: EventInput<Public>) => void
  readonly can?: (event: EventInput<Public>) => boolean
} {
  const instance = getCurrentInstance()
  // The server provides its render context, and Vue gives a component its element before setup
  // only when it hydrates one.
  const early = Boolean(instance && (inject(ssrContextKey, null) || instance.vnode.el))
  let lastRaw = early ? running.initial : running.get()
  // Vue's overloads cannot rule out a nested ref for a generic value.
  const state = shallowRef(select ? select(lastRaw) : lastRaw) as ShallowRef<unknown>
  const update = (next: S) => {
    if (Object.is(next, lastRaw)) return
    lastRaw = next
    const value = select ? select(next) : next
    if (!Object.is(state.value, value)) state.value = value
  }
  if (instance) {
    let stop: (() => void) | undefined
    onMounted(() => {
      stop = running.subscribe(update)
    })
    onBeforeUnmount(() => stop?.())
  } else if (getCurrentScope()) {
    const stop = running.subscribe(update)
    onScopeDispose(stop)
  }
  if (select) {
    return { state, send: running.send }
  }
  return {
    state,
    send: running.send,
    // `can` is only returned when `select` is absent, where `state.value` is `S`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    can: (event) => running.can(event, state.value as S),
  }
}

/**
 * Creates an actor for `fsm` and binds it to the current Vue component or `effectScope`.
 * On the server, `slot` is skipped so storage is never read during SSR.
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
  readonly state: Readonly<ShallowRef<S>>
  readonly send: (event: EventInput<Public>) => void
  readonly can: (event: EventInput<Public>) => boolean
  readonly actor: Actor<S, E, O, Public>
} => {
  const instance = getCurrentInstance()
  const ssr = Boolean(instance && inject(ssrContextKey, null))
  const resolved = ssr && options?.slot ? { ...options, slot: undefined } : options
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const running = actor(fsm, ...([resolved] as unknown as ActorArgs<S, E, O, R>))
  const { state, send, can } = useActor(running)
  return { state, send, can, actor: running }
}
