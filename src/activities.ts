import type { after } from "./after.ts"
import type { effect } from "./effect.ts"
import { resets, ignoredStep, type LooseResetOn } from "./internal.ts"
import type { invoke } from "./invoke.ts"
import { createLifetime } from "./lifetime.ts"
import { type Compilation, type Activities } from "./machine.ts"
import type { Tagged } from "./match.ts"
import type { work } from "./reconcile.ts"

export type Features = {
  readonly after?: typeof after
  readonly invoke?: typeof invoke
  readonly work?: typeof work
  readonly effect?: typeof effect
}

const missing = (name: keyof Features): never => {
  throw new TypeError(`Enable "${name}" with withWork({ ${name} })`)
}

export const configure = <S extends Tagged, E extends Tagged, O extends Tagged, R>(
  features: Features,
  { states, rawScopedEffects, requireState, describe }: Compilation<S, E, O, R>,
): Activities<S, E, O, R> => {
  if (describe && !features.work) missing("work")
  if (rawScopedEffects && !features.effect) missing("effect")
  const scopedEffects = features.effect?.scopes(rawScopedEffects, requireState) ?? []
  return {
    node: (node, { tag, to, on }) => {
      if (node.invoke && !features.invoke) missing("invoke")
      if (node.effect && !features.effect) missing("effect")
      if (node.after && !features.after) missing("after")
      const invoke = node.invoke?.((cfg) => cfg)
      const activity = features.effect?.normalize(node.effect)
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
      validate("effect", activity?.resetOn)
      return {
        to,
        on,
        ...(node.detached && { detached: true }),
        invoke,
        effect: activity,
        after: node.after,
      }
    },
    bind: (environment) =>
      createLifetime({ states, features, scopedEffects, work: describe }, environment),
    done: (state, result) =>
      features.invoke?.settle(states[state._tag], { state, kind: "done", result }) ?? ignoredStep,
    fail: (state, result) =>
      features.invoke?.settle(states[state._tag], { state, kind: "fail", result }) ?? ignoredStep,
    after: (state) => features.after?.step(states[state._tag], state) ?? ignoredStep,
    restart: (node, change) =>
      resets(node.invoke ?? node.effect, change) || resets(node.after, change),
    alarms: (state) =>
      describe && features.work ? features.work.alarms(state, describe) : new Map(),
    effect: (state, scope) =>
      features.effect?.run(states[state._tag]?.effect, { state, scope }) ?? Promise.resolve(),
  }
}
