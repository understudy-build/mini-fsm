export type Tagged = { readonly _tag: string }

/** Narrows a tagged union `U` to the variant(s) whose `_tag` matches `K`. */
export type Variant<U extends Tagged, K extends U["_tag"]> = Extract<U, { readonly _tag: K }>

/** Extracts the `State` union from a `Machine` or `Actor`. */
export type StateOf<M> = M extends { readonly initial: infer S extends Tagged } ? S : never

/** Extracts the `Event` union from a `Machine` or `Actor`. */
export type EventOf<M> = M extends {
  readonly can: (state: never, event: infer E extends Tagged) => boolean
}
  ? E
  : M extends { readonly can: (event: infer E extends Tagged) => boolean }
    ? E
    : never

/** Extracts the `Output` type from a `Machine` (`never` when the machine emits no outputs). */
export type OutputOf<M> = M extends {
  readonly transition: (state: never, event: never) => Step<Tagged, infer O>
}
  ? O
  : never

/** What a state's `run` activity gets. `signal` aborts when the machine leaves the state. */
export type Scope<E extends Tagged> = {
  readonly send: (event: E) => void
  readonly signal: AbortSignal
}

/** For each state tag, the other states it may move to. Staying in the same tag is always allowed. */
export type Graph<S extends Tagged> = {
  readonly [K in S["_tag"]]: ReadonlyArray<Exclude<S["_tag"], K>>
}

/** A handler's third argument when the machine declares an `Output` type `O`. */
export type Emit<O> = {
  /**
   * Queues `output` as a one-shot output of this transition, such as a toast, analytics event,
   * focus move, or outbox message. `transition` collects it into `step.outputs` and stays pure;
   * the actor passes it to `onOutput` once per `send`, after listeners see the new state and
   * before the next state's `run` starts. A guard that returns `state` still emits its outputs.
   *
   * Outputs never run on restore, on subscribe, in `verify` or in `can`, and a step that throws
   * `IllegalTransition` drops them. Call `emit` while the handler runs: a later call throws.
   */
  (output: O): void
}

/**
 * What one event did. `ignored`: the state has no handler for it. `refused`: a guard returned
 * `state`. `stayed`: the machine kept its tag and its running activity. `entered`: the machine
 * entered a state (or restarted it via `restart`), so its `run` activity starts.
 */
export type Step<S extends Tagged, O = never> =
  | { readonly _tag: "ignored" }
  | { readonly _tag: "refused"; readonly outputs: ReadonlyArray<O> }
  | { readonly _tag: "stayed"; readonly state: S; readonly outputs: ReadonlyArray<O> }
  | { readonly _tag: "entered"; readonly state: S; readonly outputs: ReadonlyArray<O> }

export type StepRecord<S extends Tagged, E extends Tagged, O = never> = {
  readonly prev: S
  readonly event: E
  readonly step: Step<S, O>
}

type StateHandler<
  S extends Tagged,
  E extends Tagged,
  O,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
  T extends E["_tag"],
> = [O] extends [never]
  ? (state: Variant<S, K>, event: Variant<E, T>) => Variant<S, K | To[number]>
  : (state: Variant<S, K>, event: Variant<E, T>, emit: Emit<O>) => Variant<S, K | To[number]>

/** Tags allowed as targets by every state in `G` (De Morgan intersection of `K | G[K]`). */
type GlobalTargets<S extends Tagged, G extends Graph<S>> = Exclude<
  S["_tag"],
  { readonly [K in S["_tag"]]: Exclude<S["_tag"], K | G[K][number]> }[S["_tag"]]
>

type GlobalHandler<
  S extends Tagged,
  E extends Tagged,
  O,
  G extends Graph<S>,
  T extends E["_tag"],
> = [O] extends [never]
  ? (state: S, event: Variant<E, T>) => Variant<S, NoInfer<GlobalTargets<S, G>>>
  : (state: S, event: Variant<E, T>, emit: Emit<O>) => Variant<S, NoInfer<GlobalTargets<S, G>>>

type Node<
  S extends Tagged,
  E extends Tagged,
  O,
  K extends S["_tag"],
  To extends ReadonlyArray<S["_tag"]>,
> = {
  /** The other states this one may move to. `[]` marks a final state. */
  readonly to: To
  /**
   * Each handler takes the current state and the event and returns the next state. Returning
   * `state` refuses the event. Keep handlers pure, because `verify` and `can` call them too;
   * queue one-shot effects through `emit` when the machine declares an `Output` type.
   */
  readonly on?: { readonly [T in E["_tag"]]?: StateHandler<S, E, O, K, To, T> }
  /** Events whose same-tag result restarts `run`. Any other same-tag result keeps it running. */
  readonly restart?: ReadonlyArray<E["_tag"]>
} & (
  | { readonly run?: never; readonly catch?: never }
  | {
      /**
       * Ongoing work that belongs to this state, such as a request or a timer. Runs each time the
       * machine enters the state, including when an actor starts from a restored state, once
       * someone subscribes. `signal` aborts when the machine leaves, and `send` reports results
       * as events. One-shot transition effects belong in `emit` instead.
       */
      readonly run: (state: Variant<S, K>, scope: Scope<E>) => void | Promise<void>
      /** Turns an error thrown or rejected by `run` into an event. Without it, the error is unhandled. */
      readonly catch?: (error: unknown) => E
    }
)

export type Definition<S extends Tagged, E extends Tagged, O, G extends Graph<S>> = {
  readonly initial: S
  /**
   * Machine-wide handlers shared across every state. A state's own `on` overrides a top-level
   * handler for the same event. Return types are checked against every state's `to`.
   */
  readonly on?: { readonly [T in E["_tag"]]?: GlobalHandler<S, E, O, G, T> }
  /** Every state tag must appear, so adding a state to the union fails the build until it is handled. */
  readonly states: { readonly [K in keyof G & S["_tag"]]: Node<S, E, O, K, G[K]> }
}

export type Machine<
  S extends Tagged,
  E extends Tagged,
  O = never,
  G extends Graph<S> = Graph<S>,
> = {
  readonly initial: S
  readonly graph: G
  /**
   * Pure: collects what handlers queue with `emit` into `step.outputs` and runs none of it.
   * Throws `IllegalTransition` when a handler returns a state its `to` does not list.
   */
  readonly transition: <Current extends S>(
    state: Current,
    event: E,
  ) => Step<Variant<S, Current["_tag"] | G[Current["_tag"]][number]>, O>
  /**
   * Whether `event` would change `state`: false when the state has no handler for it or a guard
   * returns `state`. Use it to disable the control that sends the event. Runs no outputs.
   */
  readonly can: (state: S, event: E) => boolean
  /**
   * Runs the state's `run` activity and returns a Promise that settles when it finishes. Errors
   * become events through `catch`, or reject if uncaught and the signal has not aborted.
   */
  readonly run: (state: S, scope: Scope<E>) => Promise<void>
}

export type Actor<S extends Tagged, E extends Tagged> = {
  /** Pre-load initial state, used by SSR/hydration before client storage takes over. */
  readonly initial: S
  readonly get: () => S
  readonly send: (event: E) => void
  /** `machine.can` against the current state (or `at`, when checking a rendered snapshot). */
  readonly can: (event: E, at?: S) => boolean
  /** Svelte store contract: calls `listener` now, then on every change. */
  readonly subscribe: (listener: (state: S) => void) => () => void
}

/**
 * Where an actor loads its first state and saves each new one. `load` may return fewer states than
 * `save` takes, as a schema that leaves out a final state does, so `Saved` can be wider than `S`.
 */
export type Slot<S, Saved = S> = {
  /** The saved state, or undefined when there is none or it no longer decodes. */
  readonly load: () => S | undefined
  readonly save: (state: Saved) => void
  readonly clear?: () => void
}

export type ActorOptions<S extends Tagged, E extends Tagged, O = never> = {
  /** Starting state (also the fallback when `slot` is empty or discards saved data). */
  readonly initial?: S
  /** Persistence slot loaded once at creation and saved on each committing step. */
  readonly slot?: Slot<S>
  /** Runs for every step, including `ignored` and `refused`, for logging or devtools. */
  readonly onStep?: (record: StepRecord<S, E, O>) => void
} & ([O] extends [never]
  ? { readonly onOutput?: never }
  : {
      /** Runs each one-shot output emitted by a handler, once per `send`, in queue order. */
      readonly onOutput: (output: O) => void
    })

export type ActorArgs<S extends Tagged, E extends Tagged, O> = [O] extends [never]
  ? [options?: NoInfer<ActorOptions<S, E, O>>]
  : [options: NoInfer<ActorOptions<S, E, O>>]

/** A handler returned a state its `to` does not list. Typed code cannot reach it; casts and JS can. */
export class IllegalTransition extends Error {
  readonly _tag = "IllegalTransition"
  override readonly name = "IllegalTransition"
  readonly from: string
  readonly to: string
  readonly event: string

  constructor(from: string, to: string, event: string) {
    super(`${from} cannot move to ${to} on ${event}`)
    this.from = from
    this.to = to
    this.event = event
  }
}

type LooseHandler<S extends Tagged, E extends Tagged, O> = (state: S, event: E, emit: Emit<O>) => S

type LooseNode<S extends Tagged, E extends Tagged, O> = {
  readonly to: ReadonlyArray<string>
  readonly on?: Readonly<Record<string, LooseHandler<S, E, O> | undefined>>
  readonly restart?: ReadonlyArray<string>
  readonly run?: (state: S, scope: Scope<E>) => void | Promise<void>
  readonly catch?: (error: unknown) => E
}

/**
 * Curried so `State`, `Event`, and optional `Output` are explicit while the graph is inferred
 * from each `to`: `machine<State, Event>()({ ... })` or `machine<State, Event, Output>()({ ... })`.
 */
export const machine =
  <S extends Tagged, E extends Tagged, O = never>(): (<const G extends Graph<S>>(
    definition: Definition<S, E, O, G>,
  ) => Machine<S, E, O, G>) =>
  (definition) => {
    // Lookup by `_tag` guarantees each handler only sees the variants it was typed for.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const states = definition.states as unknown as Readonly<Record<string, LooseNode<S, E, O>>>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const globalOn = definition.on as unknown as
      | Readonly<Record<string, LooseHandler<S, E, O> | undefined>>
      | undefined

    for (const [tag, node] of Object.entries(states)) {
      if (!node.restart) continue
      for (const eventTag of node.restart) {
        if (!node.on?.[eventTag] && !globalOn?.[eventTag]) {
          throw new Error(
            `State "${tag}" lists "${eventTag}" in \`restart\`, but has no handler for it`,
          )
        }
      }
    }

    const graph = Object.fromEntries(Object.entries(states).map(([tag, node]) => [tag, node.to]))
    const transition = (state: S, event: E): Step<S, O> => {
      const node = states[state._tag]
      const handler = node?.on?.[event._tag] ?? globalOn?.[event._tag]
      if (!node || !handler) return { _tag: "ignored" }
      const outputs: Array<O> = []
      let open = true
      let next: S
      try {
        next = handler(state, event, (output) => {
          if (!open) throw new Error("`emit` was called once its handler returned")
          outputs.push(output)
        })
      } finally {
        open = false
      }
      // A guard that returns `state` refuses, even for a `restart` event.
      if (next === state) return { _tag: "refused", outputs }
      if (next._tag !== state._tag) {
        if (!node.to.includes(next._tag)) {
          throw new IllegalTransition(state._tag, next._tag, event._tag)
        }
        return { _tag: "entered", state: next, outputs }
      }
      return {
        _tag: node.restart?.includes(event._tag) ? "entered" : "stayed",
        state: next,
        outputs,
      }
    }

    return {
      initial: definition.initial,
      // `fromEntries` drops the keys, which are exactly the tags `G` maps.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      graph: graph as never,
      // Runtime `transition` returns only `K | G[K][number]` (enforced by types and `IllegalTransition`).
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      transition: transition as never,
      // `stayed` or `entered`.
      can: (state, event) => "state" in transition(state, event),
      run: (state, scope) => {
        const node = states[state._tag]
        if (!node?.run) return Promise.resolve()
        const activity = node.run
        // `new Promise` turns a synchronous throw into a rejection, so both take one path.
        return new Promise<void>((resolve) => resolve(activity(state, scope))).catch(
          (error: unknown) => {
            // The state is gone: its late errors are dropped, like its late sends.
            if (scope.signal.aborted) return
            if (!node.catch) throw error
            scope.send(node.catch(error))
          },
        )
      },
    }
  }

/**
 * Activities run only while someone subscribes: the first subscriber starts the current
 * state's `run`, the last unsubscribe aborts it. An actor nobody subscribes to is inert,
 * so creating and discarding one (React StrictMode, SSR) has no side effects.
 */
export const actor = <S extends Tagged, E extends Tagged, O = never>(
  fsm: Machine<S, E, O>,
  ...[options]: ActorArgs<S, E, O>
): Actor<S, E> => {
  const initial = options?.initial ?? fsm.initial
  const slot = options?.slot
  const onStep = options?.onStep
  const onOutput = options?.onOutput
  let state = slot?.load() ?? initial
  let running: AbortController | undefined
  const listeners = new Set<(state: S) => void>()
  const queue: Array<{ readonly event: E; readonly signal?: AbortSignal }> = []

  const leave = () => {
    running?.abort()
    running = undefined
  }

  const start = () => {
    const controller = new AbortController()
    running = controller
    void fsm.run(state, {
      signal: controller.signal,
      // A late send from a state the machine already left is dropped.
      send: (event) => {
        if (controller.signal.aborted) return
        try {
          enqueue(event, controller.signal)
        } catch (error) {
          // A listener or handler bug is not the activity failing: report it instead of reaching `catch`.
          queueMicrotask(() => {
            throw error
          })
        }
      },
    })
  }

  // Leave, commit, save, observe, notify, run outputs, then start: listeners never see a state
  // its activity has not settled into, outputs see the committed state, and an activity never
  // starts for a state listeners have not seen. A refused step only runs `onStep` and `onOutput`.
  // The first throw stops the rest and leaves `send` once the activity has started.
  const step = (event: E) => {
    const prev = state
    const result = fsm.transition(prev, event)
    if (result._tag === "ignored") {
      onStep?.({ prev, event, step: result })
      return
    }
    if (result._tag === "entered") leave()
    try {
      if (result._tag !== "refused") {
        state = result.state
        slot?.save(state)
      }
      onStep?.({ prev, event, step: result })
      if (result._tag !== "refused") {
        for (const listener of listeners) listener(state)
      }
      if (onOutput) {
        for (const output of result.outputs) onOutput(output)
      }
    } finally {
      if (listeners.size > 0 && !running) start()
    }
  }

  // Run to completion: a send from inside an activity, listener, or output waits for the current
  // step. Checks `signal.aborted` again on dequeue so a second sync send from an exited state drops.
  const enqueue = (event: E, signal?: AbortSignal) => {
    queue.push(signal ? { event, signal } : { event })
    if (queue.length > 1) return
    try {
      while (queue.length > 0) {
        const item = queue[0]!
        if (!item.signal?.aborted) step(item.event)
        queue.shift()
      }
    } finally {
      queue.length = 0
    }
  }

  const send = (event: E) => enqueue(event)

  const subscribe = (listener: (state: S) => void) => {
    const entry = (next: S) => listener(next)
    // Call first: a throwing listener is never added, and it sees the state its activity starts from.
    entry(state)
    listeners.add(entry)
    // A step in progress starts the activity itself, once its listeners and outputs have run.
    if (queue.length === 0 && !running) start()
    return () => {
      listeners.delete(entry)
      if (listeners.size === 0) leave()
    }
  }

  return {
    initial,
    get: () => state,
    send,
    can: (event, at) => fsm.can(at ?? state, event),
    subscribe,
  }
}
