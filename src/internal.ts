import type { Features } from "./activities.ts"
import { isTime } from "./clock.ts"
import type { Tagged } from "./match.ts"
import type {
  BareTag,
  DepsInput,
  Emit,
  EventInput,
  OutputHandler,
  OutputMeta,
  Step,
  Work,
} from "./types.ts"

export type LooseResetOn = string | ReadonlyArray<string>

export type LooseStateResult<S extends Tagged> = S | string | undefined

export type LooseHandler<S extends Tagged, E extends Tagged, O extends Tagged> =
  | string
  | ((state: S, event: E, emit: Emit<O>) => LooseStateResult<S>)

export type LooseInvoke<S extends Tagged, O extends Tagged, R> = {
  readonly run: (
    state: S,
    scope: { readonly deps?: R; readonly signal: AbortSignal },
  ) => Promise<unknown>
  readonly done: string | ((state: S, result: unknown, emit: Emit<O>) => LooseStateResult<S>)
  readonly fail: string | ((state: S, error: unknown, emit: Emit<O>) => LooseStateResult<S>)
  readonly key?: (state: S) => unknown
  readonly resetOn?: LooseResetOn
}

export type LooseAfter<S extends Tagged, O extends Tagged> = {
  readonly ms: number | undefined | ((state: S) => number | undefined)
  readonly to: string | ((state: S, emit: Emit<O>) => LooseStateResult<S>)
  readonly key?: (state: S) => unknown
  readonly resetOn?: LooseResetOn
}

export type LooseEffectFn<S extends Tagged, E extends Tagged, R> = (
  state: S,
  scope: {
    readonly deps?: R
    readonly send: (event: EventInput<E>) => void
    readonly signal: AbortSignal
  },
) => void | Promise<void>

export type LooseEffectConfig<S extends Tagged, E extends Tagged, R> = {
  readonly start: LooseEffectFn<S, E, R>
  readonly catch?: (error: unknown) => EventInput<E>
  readonly key?: (state: S) => unknown
  readonly resetOn?: LooseResetOn
}

export type LooseEffect<S extends Tagged, E extends Tagged, R> =
  | LooseEffectFn<S, E, R>
  | LooseEffectConfig<S, E, R>

export type LooseNode<S extends Tagged, E extends Tagged, O extends Tagged, R> = {
  readonly detached?: boolean
  readonly to?: string | ReadonlyArray<string>
  readonly on?: Readonly<Record<string, LooseHandler<S, E, O> | undefined>>
  readonly invoke?: (
    task: (cfg: LooseInvoke<S, O, R>) => LooseInvoke<S, O, R>,
  ) => LooseInvoke<S, O, R>
  readonly after?: LooseAfter<S, O>
  readonly effect?: LooseEffect<S, E, R>
}

export type LooseScoped<S extends Tagged, E extends Tagged, O extends Tagged> = {
  readonly from: "*" | ReadonlyArray<string>
  readonly handle: LooseHandler<S, E, O>
}

export type LooseScopedEffect<S extends Tagged, E extends Tagged, R> = {
  readonly from: "*" | ReadonlyArray<string>
  readonly start: LooseEffectFn<S, E, R>
  readonly catch?: (error: unknown) => EventInput<E>
  readonly key?: (state: S) => unknown
}

export type CompiledNode<S extends Tagged, E extends Tagged, O extends Tagged, R> = {
  readonly detached?: boolean
  readonly to: ReadonlyArray<string>
  readonly on: Readonly<
    Record<string, ((state: S, event: E, emit: Emit<O>) => LooseStateResult<S>) | undefined>
  >
  readonly invoke?: LooseInvoke<S, O, R> | undefined
  readonly after?: LooseAfter<S, O> | undefined
  readonly effect?: LooseEffectConfig<S, E, R> | undefined
}

export type CompiledMachine<S extends Tagged, E extends Tagged, O extends Tagged, R> = {
  readonly features: Features
  readonly work: ((state: S, work: Work<E, R>) => void) | undefined
  readonly states: Readonly<Record<string, CompiledNode<S, E, O, R>>>
  readonly scopedEffects: ReadonlyArray<LooseScopedEffect<S, E, R>>
}

/** The actor binds work through this symbol. A null value marks an event-only machine. Shallow copies retain it. */
export const compiledSymbol: unique symbol = Symbol("mini-fsm.compiled")

export const ignoredStep: Step<never> = { _tag: "ignored" }

export const keyChanged = <S>(
  key: ((state: S) => unknown) | undefined,
  prev: S,
  next: S,
): boolean => Boolean(key && !Object.is(key(prev), key(next)))

const matchesResetOn = (resetOn: LooseResetOn | undefined, eventTag: string): boolean => {
  if (resetOn === undefined) return false
  if (resetOn === "*") return true
  return typeof resetOn === "string" ? resetOn === eventTag : resetOn.includes(eventTag)
}

export type Change<S> = { prev: S; next: S; event: string }

export const resets = <S>(
  activity: { readonly resetOn?: LooseResetOn; readonly key?: (state: S) => unknown } | undefined,
  { prev, next, event }: Change<S>,
): boolean => matchesResetOn(activity?.resetOn, event) || keyChanged(activity?.key, prev, next)

export const inFrom = (from: "*" | ReadonlyArray<string>, tag: string): boolean =>
  from === "*" || from.includes(tag)

export const resolveDelay = <S extends Tagged, O extends Tagged>(
  after: LooseAfter<S, O>,
  state: S,
): number | undefined => {
  const ms = typeof after.ms === "function" ? after.ms(state) : after.ms
  if (ms === undefined || ms === Infinity) return undefined
  if (!isTime(ms) || ms < 0) throw new RangeError(`Invalid after delay: ${ms}`)
  return ms
}

export const runActivity = <S extends Tagged, E extends Tagged, R>(
  activity: LooseEffectFn<S, E, R>,
  catchError: ((error: unknown) => EventInput<E>) | undefined,
  state: S,
  scope: {
    readonly deps?: R
    readonly send: (event: EventInput<E>) => void
    readonly signal: AbortSignal
  },
): Promise<void> =>
  // `new Promise` turns a synchronous throw into a rejection, so both take one path.
  new Promise<void>((resolve) => resolve(activity(state, scope))).catch((error: unknown) => {
    // The state/region is gone: its late errors are dropped, like its late sends.
    if (scope.signal.aborted) return
    if (!catchError) throw error
    scope.send(catchError(error))
  })

export const toTagged = <U extends Tagged>(input: U | BareTag<U>): U =>
  // A string input is always a bare tag for a payloadless variant in `U`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  (typeof input === "string" ? { _tag: input } : input) as U

export const dispatchOutput = <O extends Tagged>(
  handler: OutputHandler<O>,
  output: O,
  meta: OutputMeta,
): void => {
  if (typeof handler === "function") {
    handler(output, meta)
    return
  }
  // Indexed by `output._tag`, guaranteed to match a key in the exhaustive handler map.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const map = handler as unknown as Readonly<
    Record<string, ((value: O, meta: OutputMeta) => void) | undefined>
  >
  if (!Object.hasOwn(map, output._tag)) {
    throw new Error(`Unhandled output "${output._tag}"`)
  }
  map[output._tag]!(output, meta)
}

export const resolveDeps = <R>(input: DepsInput<R> | undefined): R | undefined =>
  // `MachineSpec["deps"]` excludes callable types, so a function here is always a `() => R` getter.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  typeof input === "function" ? (input as () => R)() : input

export const attempt = (errors: unknown[], action: () => void): void => {
  try {
    action()
  } catch (error) {
    errors.push(error)
  }
}

export const raise = (errors: unknown[]): void => {
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, "Multiple actor callbacks failed")
}
