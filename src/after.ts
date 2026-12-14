import { schedule, systemClock } from "./clock.ts"
import { attempt, resets, ignoredStep, resolveDelay, type LooseAfter } from "./internal.ts"
import type { Context, Resource } from "./lifetime.ts"
import { runCollected } from "./machine.ts"
import type { Tagged } from "./match.ts"
import type { Step } from "./types.ts"

const step = <S extends Tagged, O extends Tagged>(
  node:
    | { readonly after?: LooseAfter<S, O> | undefined; readonly to: readonly string[] }
    | undefined,
  state: S,
): Step<S, O> => {
  if (!node?.after || resolveDelay(node.after, state) === undefined) return ignoredStep
  const handler = node.after.to
  return runCollected(node, {
    prev: state,
    trigger: "after",
    compute: (emit) => (typeof handler === "string" ? handler : handler(state, emit)),
  })
}

const bind = <S extends Tagged, E extends Tagged, O extends Tagged, R>({
  options,
  states,
  publish,
}: Context<S, E, O, R>): Resource<S> => {
  let delay: number | undefined
  // A fired timer stays consumed until reset, even if its handler refused.
  let current: { cancel?: () => void } | undefined
  const stop: Resource<S>["stop"] = (batch) => {
    if (current?.cancel) batch.cleanups.push(current.cancel)
    current = undefined
  }
  const arm = (ms: number) => {
    const token: { cancel?: () => void } = {}
    token.cancel = schedule(options.clock ?? systemClock, {
      ms,
      fire: () => {
        delete token.cancel
        publish({ _tag: "after", ms }, () => current !== token)
      },
    })
    current = token
  }
  return {
    plan: (state, change) => {
      const timer = states[state._tag]?.after
      const ms = timer && resolveDelay(timer, state)
      const reset = ms === undefined || !change || resets(timer, change)
      return (batch) => {
        delay = ms
        if (reset) stop(batch)
      }
    },
    start: (_, errors) => {
      const ms = delay
      if (current || ms === undefined) return
      if (errors) attempt(errors, () => arm(ms))
      else arm(ms)
    },
    stop,
  }
}

/** Enable a state-owned timer. */
export const after: { step: typeof step; bind: typeof bind } = { step, bind }
