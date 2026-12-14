import type { after } from "./after.ts"
import type { effect } from "./effect.ts"
import {
  resets,
  ignoredStep,
  type LooseAfter,
  type LooseInvoke,
  type LooseEffect,
  type LooseScopedEffect,
  type CompiledNode,
  type Change,
} from "./internal.ts"
import type { invoke } from "./invoke.ts"
import { createLifetime, type Bind } from "./lifetime.ts"
import type { Tagged } from "./match.ts"
import type { work } from "./reconcile.ts"
import type { Machine, Step, Work } from "./types.ts"

export type Features = {
  after?: typeof after
  invoke?: typeof invoke
  work?: typeof work
  effect?: typeof effect
}

type Use<S extends Tagged, E extends Tagged, O extends Tagged, R> = {
  configure: typeof configure
} & (
  | { kind: "after"; feature: typeof after; config: LooseAfter<S, O> }
  | { kind: "invoke"; feature: typeof invoke; config: LooseInvoke<S, O, R> }
  | { kind: "effect"; feature: typeof effect; config: LooseEffect<S, E, R> }
  | {
      kind: "effects"
      feature: typeof effect
      config: Readonly<Record<string, LooseScopedEffect<S, E, R>>>
    }
  | { kind: "work"; feature: typeof work; config: (state: S, work: Work<E, R>) => void }
)
export type Uses<S extends Tagged, E extends Tagged, O extends Tagged, R> =
  | Use<S, E, O, R>
  | Use<S, E, O, R>[]

export type Activities<S extends Tagged, E extends Tagged, O extends Tagged, R> = Pick<
  Machine<S, E, O, R>,
  "effect" | "alarms"
> & {
  done: (state: S, result: unknown) => Step<S, O>
  fail: (state: S, error: unknown) => Step<S, O>
  after: (state: S) => Step<S, O>
  add: (item: Use<S, E, O, R>, tag?: string) => void
  bind: Bind<S, E, O, R>
  restart: (node: CompiledNode<S, E, O, R>, change: Change<S>) => boolean
}

export const configure = <S extends Tagged, E extends Tagged, O extends Tagged, R>({
  states,
  requireState,
}: {
  states: Record<string, CompiledNode<S, E, O, R>>
  requireState: (tag: string, context: string) => void
}): Activities<S, E, O, R> => {
  const features: Features = {}
  let describe: ((state: S, work: Work<E, R>) => void) | undefined
  let scopedEffects: LooseScopedEffect<S, E, R>[] | undefined
  return {
    add: (item, tag) => {
      const invalid = (): never => {
        throw new TypeError(
          `Invalid or duplicate "${item.kind}" in ${tag === undefined ? "machine" : 'state "' + tag + '"'} use`,
        )
      }
      if (item.kind === "work") {
        if (tag !== undefined || describe) invalid()
        features.work = item.feature
        describe = item.config
        return
      }
      if (item.kind === "effects") {
        if (tag !== undefined || scopedEffects) invalid()
        features.effect = item.feature
        scopedEffects = item.feature.scopes(item.config, requireState)
        return
      }
      if (tag === undefined) return invalid()
      const node = states[tag]
      if (!node) return invalid()
      if (item.kind === "after" ? node.after : node.invoke || node.effect) invalid()
      const config = item.kind === "effect" ? item.feature.normalize(item.config) : item.config
      const resetOn = config?.resetOn
      if (resetOn !== undefined && resetOn !== "*") {
        for (const event of typeof resetOn === "string" ? [resetOn] : resetOn) {
          if (node.on[event] === undefined) {
            throw new Error(
              `State "${tag}" lists "${event}" in \`${item.kind}.resetOn\`, but has no handler for it`,
            )
          }
        }
      }
      if (item.kind === "after") features.after = item.feature
      else if (item.kind === "invoke") features.invoke = item.feature
      else features.effect = item.feature
      states[tag] = { ...node, [item.kind]: config }
    },
    bind: (environment) =>
      createLifetime(
        { states, features, scopedEffects: scopedEffects ?? [], work: describe },
        environment,
      ),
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
