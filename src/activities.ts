import {
  ignoredStep,
  resets,
  resolveDelay,
  runActivity,
  type LooseEffect,
  type LooseEffectConfig,
  type LooseResetOn,
  type LooseScopedEffect,
} from "./internal.ts"
import { createLifetime } from "./lifetime.ts"
import { runCollected, type Compilation, type Activities } from "./machine.ts"
import type { Tagged } from "./match.ts"
import { collect } from "./reconcile.ts"
import type { Alarm, EventInput, Scope, Step, WorkKey } from "./types.ts"

const normalizeEffect = <S extends Tagged, E extends Tagged, R>(
  effect: LooseEffect<S, E, R> | undefined,
): LooseEffectConfig<S, E, R> | undefined => {
  if (effect === undefined) return undefined
  return typeof effect === "function" ? { start: effect } : effect
}

export const configure = <S extends Tagged, E extends Tagged, O extends Tagged, R>({
  states,
  rawScopedEffects,
  requireState,
  describe,
}: Compilation<S, E, O, R>): Activities<S, E, O, R> => {
  const scopedEffects: Array<LooseScopedEffect<S, E, R>> = []
  if (rawScopedEffects) {
    for (const [name, entry] of Object.entries(rawScopedEffects)) {
      if (!entry) continue
      if (entry.from !== "*") {
        for (const tag of entry.from) requireState(tag, `effect.${name}.from`)
      }
      scopedEffects.push({ ...entry })
    }
  }

  const settle =
    (kind: "done" | "fail") =>
    (state: S, result: unknown): Step<S, O> => {
      const node = states[state._tag]
      if (!node?.invoke) return ignoredStep
      const handler = node.invoke[kind]
      return runCollected(node, {
        prev: state,
        trigger: kind,
        compute: (emit) => (typeof handler === "string" ? handler : handler(state, result, emit)),
      })
    }

  const after = (state: S): Step<S, O> => {
    const node = states[state._tag]
    if (!node?.after || resolveDelay(node.after, state) === undefined) return ignoredStep
    const handler = node.after.to
    return runCollected(node, {
      prev: state,
      trigger: "after",
      compute: (emit) => (typeof handler === "string" ? handler : handler(state, emit)),
    })
  }

  return {
    node: (node, { tag, to, on }) => {
      const invoke = node.invoke?.((cfg) => cfg)
      const effect = normalizeEffect(node.effect)
      const validate = (field: string, resetOn: LooseResetOn | undefined) => {
        if (resetOn === undefined || resetOn === "*") return
        for (const event of typeof resetOn === "string" ? [resetOn] : resetOn) {
          if (!on[event]) {
            throw new Error(
              `State "${tag}" lists "${event}" in \`${field}.resetOn\`, but has no handler for it`,
            )
          }
        }
      }
      validate("after", node.after?.resetOn)
      validate("invoke", invoke?.resetOn)
      validate("effect", effect?.resetOn)
      return { to, on, ...(node.detached && { detached: true }), invoke, effect, after: node.after }
    },
    bind: (environment) => createLifetime({ states, scopedEffects, work: describe }, environment),
    done: settle("done"),
    fail: settle("fail"),
    after,
    restart: (node, change) =>
      resets(node.invoke ?? node.effect, change) || resets(node.after, change),
    alarms: (state: S) => {
      const timers = new Map<WorkKey, Alarm<E>>()
      if (describe) {
        for (const [key, job] of collect(state, describe)) {
          if (job.kind === "after") timers.set(key, job.alarm)
        }
      }
      return timers
    },
    effect: (state: S, scope: Scope<E, R>) => {
      const node = states[state._tag]
      if (!node?.effect) return Promise.resolve()
      return runActivity(
        node.effect.start,
        node.effect.catch,
        state,
        scope as {
          readonly deps?: R
          readonly send: (event: EventInput<E>) => void
          readonly signal: AbortSignal
        },
      )
    },
  }
}
