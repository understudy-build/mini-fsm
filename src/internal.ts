import type { Tagged } from "./match.ts"
import type { DepsInput, Emit, EventInput, OutputHandler, Step } from "./types.ts"

export type LooseHandler<S extends Tagged, E extends Tagged, O> = (
  state: S,
  event: E,
  emit: Emit<O>,
) => S | undefined

export type LooseInvoke<S extends Tagged, O, R> = {
  readonly run: (
    state: S,
    scope: { readonly deps?: R; readonly signal: AbortSignal },
  ) => Promise<unknown>
  readonly done: (state: S, result: unknown, emit: Emit<O>) => S
  readonly fail: (state: S, error: unknown, emit: Emit<O>) => S
  readonly key?: (state: S) => unknown
  readonly abortOnUnsubscribe?: boolean
}

export type LooseAfter<S extends Tagged, O> = {
  readonly ms: number | ((state: S) => number | undefined)
  readonly to: (state: S, emit: Emit<O>) => S
  readonly key?: (state: S) => unknown
}

export type LooseNode<S extends Tagged, E extends Tagged, O, R> = {
  readonly to: ReadonlyArray<string>
  readonly on?: Readonly<Record<string, LooseHandler<S, E, O> | undefined>>
  readonly restart?: ReadonlyArray<string>
  readonly invoke?: (
    task: (cfg: LooseInvoke<S, O, R>) => LooseInvoke<S, O, R>,
  ) => LooseInvoke<S, O, R>
  readonly after?: LooseAfter<S, O>
  readonly run?: (
    state: S,
    scope: {
      readonly deps?: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    },
  ) => void | Promise<void>
  readonly catch?: (error: unknown) => E
}

export type LooseScoped<S extends Tagged, E extends Tagged, O> = {
  readonly from: "*" | ReadonlyArray<string>
  readonly handle: LooseHandler<S, E, O>
}

export type CompiledNode<S extends Tagged, E extends Tagged, O, R> = Omit<
  LooseNode<S, E, O, R>,
  "invoke" | "on"
> & {
  readonly on: Readonly<Record<string, LooseHandler<S, E, O> | undefined>>
  readonly invoke?: LooseInvoke<S, O, R> | undefined
}

export type CompiledMachine = {
  readonly states: Readonly<Record<string, CompiledNode<Tagged, Tagged, Tagged, unknown>>>
}

/** Symbol carrying compiled metadata on `Machine` instances (survives shallow `{ ...fsm }` copies). */
export const compiledSymbol: unique symbol = Symbol("mini-fsm.compiled")

export const ignoredStep: Step<never> = { _tag: "ignored" }

export const keyChanged = <S>(
  key: ((state: S) => unknown) | undefined,
  prev: S,
  next: S,
): boolean => Boolean(key && !Object.is(key(prev), key(next)))

export const resolveDelay = <S extends Tagged, O>(
  after: LooseAfter<S, O>,
  state: S,
): number | undefined => (typeof after.ms === "function" ? after.ms(state) : after.ms)

export const toEvent = <E extends Tagged>(input: EventInput<E>): E =>
  // A string input is always a bare tag for a payloadless event in `E`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  (typeof input === "string" ? { _tag: input } : input) as E

export const dispatchOutput = <O extends Tagged>(handler: OutputHandler<O>, output: O): void => {
  if (typeof handler === "function") {
    handler(output)
    return
  }
  // Indexed by `output._tag`, guaranteed to match a key in the exhaustive handler map.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const map = handler as unknown as Readonly<Record<string, ((value: O) => void) | undefined>>
  if (!Object.hasOwn(map, output._tag)) {
    throw new Error(`Unhandled output "${output._tag}"`)
  }
  map[output._tag]!(output)
}

export const resolveDeps = <R>(input: DepsInput<R> | undefined): R | undefined =>
  // `MachineSpec["deps"]` excludes callable types, so a function here is always a `() => R` getter.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  typeof input === "function" ? (input as () => R)() : input
