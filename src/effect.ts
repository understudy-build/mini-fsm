import {
  resets,
  inFrom,
  keyChanged,
  runActivity,
  type LooseScopedEffect,
  type LooseEffect,
  type LooseEffectConfig,
} from "./internal.ts"
import type { Context, Resource } from "./lifetime.ts"
import type { Tagged } from "./match.ts"
import { registry } from "./registry.ts"
import { sender } from "./scope.ts"
import type { Scope, EventInput } from "./types.ts"

const normalizeEffect = <S extends Tagged, E extends Tagged, R>(
  effect: LooseEffect<S, E, R> | undefined,
): LooseEffectConfig<S, E, R> | undefined => {
  if (effect === undefined) return undefined
  return typeof effect === "function" ? { start: effect } : effect
}

const scopes = <S extends Tagged, E extends Tagged, R>(
  rawScopedEffects: Readonly<Record<string, LooseScopedEffect<S, E, R> | undefined>> | undefined,
  requireState: (tag: string, context: string) => void,
): LooseScopedEffect<S, E, R>[] => {
  const scopedEffects: Array<LooseScopedEffect<S, E, R>> = []
  if (rawScopedEffects) {
    for (const [name, entry] of Object.entries(rawScopedEffects)) {
      if (!entry) continue
      if (entry.from !== "*") {
        for (const tag of entry.from) requireState(tag, `effects.${name}.from`)
      }
      scopedEffects.push({ ...entry })
    }
  }

  return scopedEffects
}

const run = <S extends Tagged, E extends Tagged, R>(
  activity: LooseEffectConfig<S, E, R> | undefined,
  { state, scope }: { state: S; scope: Scope<E, R> },
): Promise<void> => {
  if (!activity) return Promise.resolve()
  return runActivity(
    activity.start,
    activity.catch,
    state,
    scope as {
      readonly deps?: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    },
  )
}

// Compiled entries are private keys. A caller can use the same name for a timer.
const bind = <S extends Tagged, E extends Tagged, O extends Tagged, R>(
  context: Context<S, E, O, R>,
): Resource<S> => {
  const { states, scopedEffects, fsm, report } = context
  const scope = sender(context)
  const { live, open, detach, stop } = registry<LooseScopedEffect<S, E, R>, S>()
  let current: AbortController | undefined
  const leave: Resource<S>["stop"] = (batch) => {
    if (current) batch.controllers.push(current)
    current = undefined
  }
  return {
    plan: (state, change) => {
      const reset = !change || resets(states[state._tag]?.effect, change)
      const departed: LooseScopedEffect<S, E, R>[] = []
      for (const [entry, handle] of live) {
        if (!inFrom(entry.from, state._tag) || keyChanged(entry.key, handle.identity, state))
          departed.push(entry)
      }
      return (batch) => {
        if (reset) leave(batch)
        for (const entry of departed) detach(entry, batch)
        for (const handle of live.values()) handle.identity = state
      }
    },
    start: (state) => {
      if (!current && states[state._tag]?.effect) {
        const controller = new AbortController()
        current = controller
        void fsm.effect(state, scope(controller)).catch(report)
        if (controller.signal.aborted) return
      }
      for (const entry of scopedEffects) {
        if (live.has(entry) || !inFrom(entry.from, state._tag)) continue
        const { controller } = open(entry, state)
        void runActivity(entry.start, entry.catch, state, scope(controller)).catch(report)
        if (controller.signal.aborted) return
      }
    },
    stop: (batch) => {
      leave(batch)
      stop(batch)
    },
  }
}

/** Enable state and shared subscriptions. */
export const effect: {
  normalize: typeof normalizeEffect
  scopes: typeof scopes
  run: typeof run
  bind: typeof bind
} = { normalize: normalizeEffect, scopes, run, bind }
