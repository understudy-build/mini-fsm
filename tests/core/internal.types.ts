import { expectTypeOf } from "vitest"

import { useActor, useMachine } from "../../src/adapters/react.ts"
import { createMachine as solid } from "../../src/adapters/solid.ts"
import { createMachine as svelte } from "../../src/adapters/svelte.ts"
import { useMachine as vue } from "../../src/adapters/vue.ts"
import { verify } from "../../src/verify.ts"
import { actor, withWork, effect, work, type EventOf } from "../../src/work.ts"

const machine = withWork({ effect, work })

type Command = { _tag: "connect" }
type Message = { _tag: "online"; id: number }

const client = machine<{
  state: { _tag: "connecting" } | { _tag: "connected"; id: number }
  event: Command
  internal: Message
}>()({
  initial: { _tag: "connecting" },
  states: {
    connecting: {
      to: ["connected"],
      effect: (_, { send }) => send({ _tag: "online", id: 1 }),
      on: { online: (_, { id }) => ({ _tag: "connected", id }) },
    },
    connected: { to: ["connecting"], on: { connect: () => ({ _tag: "connecting" }) } },
  },
})

const online: Message = { _tag: "online", id: 1 }
const running = actor(client, {
  onStep: ({ trigger }) => {
    if (trigger._tag === "event") expectTypeOf(trigger.event).toEqualTypeOf<Command | Message>()
  },
})
expectTypeOf<EventOf<typeof client>>().toEqualTypeOf<Command | Message>()
expectTypeOf<EventOf<typeof running>>().toEqualTypeOf<Command>()
client.transition(client.initial, online)
verify(client, { events: ["connect", online] })
running.send("connect")
// @ts-expect-error a caller cannot impersonate the connection
running.send(online)
// @ts-expect-error internal messages are absent from public controls
running.can(online)
// @ts-expect-error React shared actor
useActor(running).send(online)
// @ts-expect-error React
useMachine(client).send(online)
// @ts-expect-error Vue
vue(client).send(online)
// @ts-expect-error Solid
solid(client).actor.send(online)
// @ts-expect-error Svelte
svelte(client).send(online)

machine<{ state: { _tag: "idle" }; event: Command; internal: Command }>()(
  // @ts-expect-error a tag cannot be both public and internal
  { initial: { _tag: "idle" }, states: { idle: { to: [] } } },
)

machine<{ state: { _tag: "idle" }; event: Command; internal: Message }>()({
  initial: { _tag: "idle" },
  states: { idle: { to: [] } },
  work: (_, { after, task }) => {
    // @ts-expect-error choose relative time or absolute time
    after("expiry", { at: 123, ms: 500, event: "connect" })
    // @ts-expect-error this message needs a payload
    after("expiry", { at: 123, event: "online" })
    task("load", {
      run: async () => 1,
      done: (id) => {
        expectTypeOf(id).toEqualTypeOf<number>()
        return { _tag: "online", id }
      },
      fail: () => "connect",
    })
  },
})

machine<{ state: { _tag: "idle" }; event: Command; internal?: Command }>()(
  // @ts-expect-error optional internal events must also be disjoint
  { initial: { _tag: "idle" }, states: { idle: { to: [] } } },
)

type Route = { _tag: "a" } | { _tag: "b" } | { _tag: "c" }
type Choose = { _tag: "choose"; stay: boolean }
const choice = machine<{ state: Route; event: Choose }>()({
  initial: { _tag: "a" },
  states: {
    a: { to: ["b"], on: { choose: (_, e) => ({ _tag: e.stay ? "a" : "b" }) } },
    b: { to: [] },
    c: { to: [] },
  },
})
const selected = choice.transition({ _tag: "a" }, { _tag: "choose", stay: true })
expectTypeOf(selected._tag).toEqualTypeOf<"entered" | "stayed">()
if (selected._tag === "stayed") expectTypeOf(selected.state._tag).toEqualTypeOf<"a">()

declare const optional: { choose?: (s: { _tag: "a" }, e: Choose) => { _tag: "b" } }
const maybe = machine<{ state: Route; event: Choose }>()({
  initial: { _tag: "a" },
  states: { a: { to: ["b"], on: optional }, b: { to: [] }, c: { to: [] } },
})
const attempt = maybe.transition({ _tag: "a" }, { _tag: "choose", stay: true })
expectTypeOf(attempt._tag).toEqualTypeOf<"ignored" | "stayed" | "entered" | "refused">()
if ("state" in attempt) expectTypeOf(attempt.state._tag).toEqualTypeOf<"a" | "b">()

declare const handlers: {
  choose?: { from: readonly ["a"]; handle: (s: { _tag: "a" }, e: Choose) => { _tag: "b" } }
}
const shared = machine<{ state: Route; event: Choose }>()({
  initial: { _tag: "a" },
  on: handlers,
  states: { a: { to: ["b"] }, b: { to: [] }, c: { to: [] } },
})
const sharedResult = shared.transition({ _tag: "a" }, { _tag: "choose", stay: false })
expectTypeOf(sharedResult._tag).toEqualTypeOf<"ignored" | "stayed" | "entered" | "refused">()
if ("state" in sharedResult) expectTypeOf(sharedResult.state._tag).toEqualTypeOf<"a" | "b">()

type OptionalNode = { to: readonly ["b"]; on?: Required<typeof optional> }
declare const node: OptionalNode
const localDefinition = machine<{ state: Route; event: Choose }>()({
  initial: { _tag: "a" },
  states: { a: node, b: { to: [] }, c: { to: [] } },
})
const optionalResult = localDefinition.transition({ _tag: "a" }, { _tag: "choose", stay: false })
expectTypeOf<"ignored">().toExtend<typeof optionalResult._tag>()
if ("state" in optionalResult) expectTypeOf(optionalResult.state._tag).toExtend<"a" | "b">()

declare const nodeUnion: Required<OptionalNode> | Pick<OptionalNode, "to">
const unionDefinition = machine<{ state: Route; event: Choose }>()({
  initial: { _tag: "a" },
  states: { a: nodeUnion, b: { to: [] }, c: { to: [] } },
})
const unionResult = unionDefinition.transition({ _tag: "a" }, { _tag: "choose", stay: false })
expectTypeOf<"ignored">().toExtend<typeof unionResult._tag>()
if ("state" in unionResult) expectTypeOf(unionResult.state._tag).toExtend<"a" | "b">()

declare const sharedOptions: { on?: Required<typeof handlers> }
const optionalDefinition = machine<{ state: Route; event: Choose }>()({
  ...sharedOptions,
  initial: { _tag: "a" },
  states: { a: { to: ["b"] }, b: { to: [] }, c: { to: [] } },
})
const optionalSharedResult = optionalDefinition.transition(
  { _tag: "a" },
  { _tag: "choose", stay: false },
)
expectTypeOf<"ignored">().toExtend<typeof optionalSharedResult._tag>()
if ("state" in optionalSharedResult)
  expectTypeOf(optionalSharedResult.state._tag).toExtend<"a" | "b">()

const override = machine<{ state: Route; event: Choose }>()({
  initial: { _tag: "a" },
  on: { choose: { from: ["a"], handle: () => ({ _tag: "a" }) } },
  states: { a: nodeUnion, b: { to: [] }, c: { to: [] } },
})
const overridden = override.transition({ _tag: "a" }, { _tag: "choose", stay: false })
if ("state" in overridden) expectTypeOf(overridden.state._tag).toEqualTypeOf<"a" | "b">()

declare const alternatives: Required<typeof optional> | { reset: () => { _tag: "a" } }
const handlerUnion = machine<{ state: Route; event: Choose | { _tag: "reset" } }>()({
  initial: { _tag: "a" },
  on: { choose: { from: ["a"], handle: () => ({ _tag: "a" }) } },
  states: { a: { to: ["b"], on: alternatives }, b: { to: [] }, c: { to: [] } },
})
const viaHandler = handlerUnion.transition({ _tag: "a" }, { _tag: "choose", stay: false })
if ("state" in viaHandler) expectTypeOf(viaHandler.state._tag).toEqualTypeOf<"a" | "b">()

const shorthand = machine<{
  state: Route
  event: { _tag: "open" } | { _tag: "reset" } | Choose
}>()({
  initial: "a",
  on: { reset: { from: ["b"], handle: "a" } },
  states: {
    a: { to: "b", on: { open: "b", choose: (s, e) => (e.stay ? s : undefined) } },
    b: { to: "a" },
    c: {},
  },
})
const opened = shorthand.transition({ _tag: "a" }, "open")
expectTypeOf(opened.state._tag).toEqualTypeOf<"b">()
expectTypeOf(shorthand.transition(opened.state, "reset").state._tag).toEqualTypeOf<"a">()
const guarded = shorthand.transition({ _tag: "a" }, { _tag: "choose", stay: true })
expectTypeOf(guarded._tag).toEqualTypeOf<"refused" | "stayed" | "entered">()
