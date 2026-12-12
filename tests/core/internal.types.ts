import { expectTypeOf } from "vitest"

import { useActor, useMachine } from "../../src/adapters/react.ts"
import { createMachine as solid } from "../../src/adapters/solid.ts"
import { createMachine as svelte } from "../../src/adapters/svelte.ts"
import { useMachine as vue } from "../../src/adapters/vue.ts"
import { actor, machine, type EventOf } from "../../src/index.ts"
import { verify } from "../../src/verify.ts"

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
