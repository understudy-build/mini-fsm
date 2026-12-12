import type { Tagged } from "./match.ts"
import type {
  Clock,
  DepsInput,
  Emit,
  EventInput,
  OutputHandler,
  OutputMeta,
  Step,
} from "./types.ts"

export type LooseHandler<S extends Tagged, E extends Tagged, O> = (
  state: S,
  event: E,
  emit: Emit<O>,
) => S | Record<string, unknown> | undefined

export type LooseAlways<S extends Tagged, O> = (state: S, emit: Emit<O>) => S | undefined

export type LooseInvoke<S extends Tagged, O, R> = {
  readonly run: (
    state: S,
    scope: { readonly deps?: R; readonly signal: AbortSignal },
  ) => Promise<unknown>
  readonly done: (
    state: S,
    result: unknown,
    emit: Emit<O>,
  ) => S | Record<string, unknown> | undefined
  readonly fail: (
    state: S,
    error: unknown,
    emit: Emit<O>,
  ) => S | Record<string, unknown> | undefined
  readonly when?: (state: S) => boolean
  readonly key?: (state: S) => unknown
  readonly restart?: ReadonlyArray<string>
}

export type LooseScopedInvoke<S extends Tagged, O, R> = {
  readonly name: string
  readonly from: "*" | ReadonlyArray<string>
  readonly when?: (state: S) => boolean
  readonly restart?: ReadonlyArray<string>
  readonly items?: (state: S) => ReadonlyArray<unknown>
  readonly key?: (a: unknown, b?: unknown) => unknown
  readonly run: (
    a: unknown,
    b: unknown,
    c?: { readonly deps?: R; readonly signal: AbortSignal },
  ) => Promise<unknown>
  readonly done: (
    state: S,
    result: unknown,
    a?: unknown,
    b?: Emit<O>,
  ) => S | Record<string, unknown> | undefined
  readonly fail: (
    state: S,
    error: unknown,
    a?: unknown,
    b?: Emit<O>,
  ) => S | Record<string, unknown> | undefined
}

export type LooseAfter<S extends Tagged, O> = {
  readonly ms?: number | undefined | ((state: S) => number | undefined)
  readonly at?: number | undefined | ((state: S) => number | undefined)
  readonly to: (state: S, emit: Emit<O>) => S | Record<string, unknown> | undefined
  readonly when?: (state: S) => boolean
  readonly key?: (state: S) => unknown
  readonly restart?: ReadonlyArray<string>
}

export type LooseScopedAfter<S extends Tagged, O> = {
  readonly name: string
  readonly from: "*" | ReadonlyArray<string>
  readonly when?: (state: S) => boolean
  readonly restart?: ReadonlyArray<string>
  readonly items?: (state: S) => ReadonlyArray<unknown>
  readonly key?: (a: unknown, b?: unknown) => unknown
  readonly ms?: number | undefined | ((a: unknown, b?: unknown) => number | undefined)
  readonly at?: number | undefined | ((a: unknown, b?: unknown) => number | undefined)
  readonly to: (state: S, a?: unknown, b?: Emit<O>) => S | Record<string, unknown> | undefined
}

export type LooseRunFn<S extends Tagged, E extends Tagged, R> = (
  state: S,
  scope: {
    readonly deps?: R
    readonly send: (event: EventInput<E>) => void
    readonly signal: AbortSignal
  },
) => void | Promise<void>

export type LooseStateRun<S extends Tagged, E extends Tagged, R> = {
  readonly start: LooseRunFn<S, E, R>
  readonly when?: (state: S) => boolean
  readonly key?: (state: S) => unknown
  readonly restart?: ReadonlyArray<string>
  readonly catch?: (error: unknown) => E
}

export type LooseNode<S extends Tagged, E extends Tagged, O, R> = {
  readonly to: ReadonlyArray<string>
  readonly detached?: boolean
  readonly on?: Readonly<Record<string, LooseHandler<S, E, O> | undefined>>
  readonly always?: LooseAlways<S, O>
  readonly restart?: ReadonlyArray<string>
  readonly invoke?: (
    task: (cfg: LooseInvoke<S, O, R>) => LooseInvoke<S, O, R>,
  ) => LooseInvoke<S, O, R>
  readonly after?: LooseAfter<S, O>
  readonly run?: LooseRunFn<S, E, R> | LooseStateRun<S, E, R>
  readonly catch?: (error: unknown) => E
}

export type LooseScopedRule<S extends Tagged, E extends Tagged, O> = {
  readonly from: "*" | ReadonlyArray<string>
  readonly handle: LooseHandler<S, E, O>
}

export type LooseScopedOnEntry<S extends Tagged, E extends Tagged, O> =
  | LooseScopedRule<S, E, O>
  | ((
      rule: (r: LooseScopedRule<S, E, O>) => LooseScopedRule<S, E, O>,
    ) => ReadonlyArray<LooseScopedRule<S, E, O>>)

export type LooseScopedRun<S extends Tagged, E extends Tagged, R> = {
  readonly name: string
  readonly from: "*" | ReadonlyArray<string>
  readonly when?: (state: S) => boolean
  readonly restart?: ReadonlyArray<string>
  readonly items?: (state: S) => ReadonlyArray<unknown>
  readonly key?: (a: unknown, b?: unknown) => unknown
  readonly start: (
    a: unknown,
    b: unknown,
    c?: {
      readonly deps?: R
      readonly send: (event: EventInput<E>) => void
      readonly signal: AbortSignal
    },
  ) => void | Promise<void>
  readonly catch?: (error: unknown, item?: unknown) => E
}

export type CompiledNode<S extends Tagged, E extends Tagged, O, R> = {
  readonly to: ReadonlyArray<string>
  readonly detached: boolean
  readonly on: Readonly<Record<string, LooseHandler<S, E, O> | undefined>>
  readonly always?: LooseAlways<S, O> | undefined
  readonly restart?: ReadonlyArray<string> | undefined
  readonly invoke?: LooseInvoke<S, O, R> | undefined
  readonly after?: LooseAfter<S, O> | undefined
  readonly run?: LooseStateRun<S, E, R> | undefined
}

export type StepMetaResult<S extends Tagged, O> = {
  readonly step: Step<S, O>
  readonly leftTag: boolean
}

export type CompiledMachine = {
  readonly states: Readonly<Record<string, CompiledNode<Tagged, Tagged, Tagged, unknown>>>
  readonly scopedInvokes: ReadonlyArray<LooseScopedInvoke<Tagged, Tagged, unknown>>
  readonly scopedInvokesByName: Readonly<
    Record<string, LooseScopedInvoke<Tagged, Tagged, unknown> | undefined>
  >
  readonly scopedRuns: ReadonlyArray<LooseScopedRun<Tagged, Tagged, unknown>>
  readonly scopedAfters: ReadonlyArray<LooseScopedAfter<Tagged, Tagged>>
  readonly scopedAftersByName: Readonly<
    Record<string, LooseScopedAfter<Tagged, Tagged> | undefined>
  >
  readonly stepWithMeta: (
    state: Tagged,
    trigger: { readonly _tag: string },
  ) => StepMetaResult<Tagged, Tagged>
}

export type ResolvedSchedule = {
  readonly mode: "ms" | "at"
  readonly value: number
}

/** Symbol carrying compiled metadata on `Machine` instances (survives shallow `{ ...fsm }` copies). */
export const compiledSymbol: unique symbol = Symbol("mini-fsm.compiled")

export const ignoredStep: Step<never> = { _tag: "ignored" }

export const defaultClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  // Handles passed to `clearTimeout` always originate from `defaultClock.setTimeout`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export const keyChanged = <S>(
  key: ((state: S) => unknown) | undefined,
  prev: S,
  next: S,
): boolean => Boolean(key && !Object.is(key(prev), key(next)))

export const inFrom = (from: "*" | ReadonlyArray<string>, tag: string): boolean =>
  from === "*" || from.includes(tag)

export const isEnabled = <S>(when: ((state: S) => boolean) | undefined, state: S): boolean =>
  when ? when(state) : true

export const resolveSchedule = <A, B = undefined>(
  entry: {
    readonly ms?: number | undefined | ((a: A, b: B) => number | undefined)
    readonly at?: number | undefined | ((a: A, b: B) => number | undefined)
  },
  arg1: A,
  arg2?: B,
): ResolvedSchedule | undefined => {
  if ("at" in entry && entry.at !== undefined) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const at = typeof entry.at === "function" ? entry.at(arg1, arg2 as B) : entry.at
    if (at === undefined || at === Infinity) return undefined
    if (!Number.isFinite(at)) throw new RangeError(`Invalid after deadline: ${at}`)
    return { mode: "at", value: at }
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const ms = typeof entry.ms === "function" ? entry.ms(arg1, arg2 as B) : entry.ms
  if (ms === undefined || ms === Infinity) return undefined
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`Invalid after delay: ${ms}`)
  return { mode: "ms", value: ms }
}

export const scheduleChanged = (
  a: ResolvedSchedule | undefined,
  b: ResolvedSchedule | undefined,
): boolean => {
  if (a === undefined && b === undefined) return false
  if (a === undefined || b === undefined) return true
  return a.mode !== b.mode || !Object.is(a.value, b.value)
}

export const scheduleDelayMs = (schedule: ResolvedSchedule, clock: Clock): number =>
  schedule.mode === "at" ? Math.max(0, schedule.value - clock.now()) : schedule.value

export const isAbortError = (error: unknown, signal: AbortSignal): boolean => {
  if (!signal.aborted) return false
  if (error === signal.reason) return true
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "AbortError"
  }
  return error instanceof Error && error.name === "AbortError"
}

export const runActivity = <E extends Tagged>(
  start: () => void | Promise<void>,
  catchError: ((error: unknown) => E) | undefined,
  scope: {
    readonly send: (event: EventInput<E>) => void
    readonly signal: AbortSignal
  },
  onCleanupError?: (error: unknown) => void,
): Promise<void> => {
  let promise: Promise<void>
  try {
    promise = Promise.resolve(start())
  } catch (error) {
    promise = Promise.reject(error)
  }
  return promise.catch((error: unknown) => {
    if (scope.signal.aborted) {
      if (isAbortError(error, scope.signal)) return
      if (onCleanupError) {
        onCleanupError(error)
        return
      }
      throw error
    }
    if (!catchError) throw error
    scope.send(catchError(error))
  })
}

export const toEvent = <E extends Tagged>(input: EventInput<E>): E =>
  // A string input is always a bare tag for a payloadless event in `E`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  (typeof input === "string" ? { _tag: input } : input) as E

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

export const abortAllReverse = (
  controllers: ReadonlyArray<AbortController>,
  errors: Array<unknown>,
): void => {
  for (let i = controllers.length - 1; i >= 0; i--) {
    try {
      controllers[i]!.abort()
    } catch (error) {
      errors.push(error)
    }
  }
}

export const combineErrors = (errors: ReadonlyArray<unknown>): unknown =>
  errors.length === 1 ? errors[0] : new AggregateError(errors, "Multiple errors during step")

export const toItemKey = (raw: unknown): string | number => {
  if (typeof raw === "string" || typeof raw === "number") return raw
  throw new TypeError(`Item key must be a string or number, got ${typeof raw}`)
}
