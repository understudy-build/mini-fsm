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
 * Subscribes a Vue component or `effectScope` (such as a Pinia store) to an existing `actor`.
 * Inside a component, activities start on mount and server/hydration render `running.initial`
 * before moving to `running.get()`. Inside an `effectScope` without a component instance,
 * subscription runs immediately and cleans up on scope disposal.
 */
export const useActor = <S extends Tagged, E extends Tagged, O extends Tagged = Tagged>(
  running: Actor<S, E, O>,
): readonly [
  Readonly<ShallowRef<S>>,
  (event: EventInput<E>) => SendResult<S, O>,
  (event: EventInput<E>) => boolean,
] => {
  const instance = getCurrentInstance()
  // The server provides its render context, and Vue gives a component its element before setup
  // only when it hydrates one.
  const early = Boolean(instance && (inject(ssrContextKey, null) || instance.vnode.el))
  // Vue's overloads cannot rule out a nested ref for a generic `S`; states are plain tagged objects.
  const state = shallowRef(early ? running.initial : running.get()) as ShallowRef<S>
  if (instance) {
    let stop: (() => void) | undefined
    onMounted(() => {
      stop = running.subscribe((next) => {
        state.value = next
      })
    })
    onBeforeUnmount(() => stop?.())
  } else if (getCurrentScope()) {
    const stop = running.subscribe((next) => {
      state.value = next
    })
    onScopeDispose(stop)
  }
  return [state, running.send, (event) => running.can(event, state.value)] as const
}

/**
 * Creates an actor for `fsm` and binds it to the current Vue component or `effectScope`.
 * On the server, `slot` and `start` are skipped so storage and effects never run during SSR.
 */
export const useMachine = <S extends Tagged, E extends Tagged, O extends Tagged = never, R = never>(
  fsm: Machine<S, E, O, R>,
  ...[options]: ActorArgs<S, E, O, R>
): readonly [
  Readonly<ShallowRef<S>>,
  (event: EventInput<E>) => SendResult<S, O>,
  (event: EventInput<E>) => boolean,
  Actor<S, E, O>,
] => {
  const instance = getCurrentInstance()
  const ssr = Boolean(instance && inject(ssrContextKey, null))
  const resolved = ssr && options ? { ...options, slot: undefined, start: false } : options
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const running = actor(fsm, ...([resolved] as unknown as ActorArgs<S, E, O, R>))
  const [state, send, can] = useActor(running)
  return [state, send, can, running] as const
}
