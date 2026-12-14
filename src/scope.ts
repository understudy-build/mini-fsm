import { resolveDeps, toTagged } from "./internal.ts"
import type { Context } from "./lifetime.ts"
import type { Tagged } from "./match.ts"
import type { DepsInput, InvokeScope, Scope } from "./types.ts"

export const requestScope = <R>(
  input: DepsInput<R> | undefined,
  { signal }: AbortController,
): InvokeScope<R> => {
  const deps = resolveDeps(input)
  // ActorArgs checks whether the machine needs dependencies.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return (deps === undefined ? { signal } : { signal, deps }) as InvokeScope<R>
}

export const sender =
  <S extends Tagged, E extends Tagged, O extends Tagged, R>({
    options,
    generation,
    publish,
  }: Context<S, E, O, R>): ((controller: AbortController) => Scope<E, R>) =>
  (controller) => {
    const owner = generation()
    const stale = () => generation() !== owner || controller.signal.aborted
    // Add the owner-bound sender to the conditional dependency shape.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return {
      ...requestScope(options.deps, controller),
      send: (input) => publish({ _tag: "event", event: toTagged(input) }, stale),
    } as Scope<E, R>
  }
