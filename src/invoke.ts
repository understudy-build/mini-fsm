import { ignoredStep, resets, type LooseInvoke } from "./internal.ts"
import type { Context, Resource } from "./lifetime.ts"
import { runCollected } from "./machine.ts"
import type { Tagged } from "./match.ts"
import { requestScope } from "./scope.ts"
import type { Step } from "./types.ts"

const settle = <S extends Tagged, O extends Tagged, R>(
  node:
    | { readonly invoke?: LooseInvoke<S, O, R> | undefined; readonly to: readonly string[] }
    | undefined,
  { state, kind, result }: { state: S; kind: "done" | "fail"; result: unknown },
): Step<S, O> => {
  if (!node?.invoke) return ignoredStep
  const handler = node.invoke[kind]
  return runCollected(node, {
    prev: state,
    trigger: kind,
    compute: (emit) => (typeof handler === "string" ? handler : handler(state, result, emit)),
  })
}

const bind = <S extends Tagged, E extends Tagged, O extends Tagged, R>({
  options,
  states,
  publish,
}: Context<S, E, O, R>): Resource<S> => {
  let current: AbortController | "settled" | undefined
  const stop: Resource<S>["stop"] = (batch) => {
    if (current && current !== "settled") batch.controllers.push(current)
    current = undefined
  }
  return {
    plan: (state, change) =>
      !change || resets(states[state._tag]?.invoke, change) ? stop : undefined,
    start: (state) => {
      const request = states[state._tag]?.invoke
      if (current || !request) return
      const controller = new AbortController()
      current = controller
      const scope = requestScope(options.deps, controller)
      const finish = (
        outcome: { _tag: "done"; result: unknown } | { _tag: "fail"; error: unknown },
      ) => {
        if (current === controller) current = "settled"
        publish(outcome, () => controller.signal.aborted)
      }
      let promise: Promise<unknown>
      try {
        promise = Promise.resolve(request.run(state, scope))
      } catch (error) {
        promise = Promise.reject(error)
      }
      void promise.then(
        (result) => finish({ _tag: "done", result }),
        (error: unknown) => finish({ _tag: "fail", error }),
      )
    },
    stop,
  }
}

/** Enable a state-owned request with done and fail handlers. */
export const invoke: { bind: typeof bind; settle: typeof settle } = { bind, settle }
