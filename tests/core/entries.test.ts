import { expect, expectTypeOf, test } from "vitest"

import { actor, machine } from "../../src/index.ts"
import { manualClock } from "../../src/verify.ts"
import { machine as withWork } from "../../src/work.ts"

type Door = {
  state: { _tag: "open" } | { _tag: "closed" }
  event: { _tag: "open" } | { _tag: "close" }
}

test("an event-driven actor queues sends from outputs and resolves state waits", async () => {
  const door = machine<Door & { output: { _tag: "bell" } }>()({
    initial: "closed",
    states: {
      closed: {
        to: "open",
        on: {
          open: (_, __, emit) => {
            emit("bell")
            return "open"
          },
        },
      },
      open: { to: "closed", on: { close: "closed" } },
    },
  })
  const step = door.transition({ _tag: "open" }, "close")
  expectTypeOf(step.state._tag).toEqualTypeOf<"closed">()
  const running = actor(door, { onOutput: { bell: () => running.send("close") } })
  const seen: string[] = []
  running.subscribe((state) => seen.push(state._tag))
  const opened = running.waitFor("open")
  running.send("open")
  await expect(opened).resolves.toEqual({ _tag: "open" })
  expect(seen).toEqual(["closed", "open", "closed"])
  running.stop()
})

test("only the machine definition needs the work import to schedule a timer", () => {
  const definition = {
    initial: "open",
    states: { open: { to: "closed", after: { ms: 10, to: "closed" } }, closed: {} },
  } as const
  // @ts-expect-error A timer requires the machine builder from /work.
  expect(() => machine<Door>()(definition)).toThrow("@understudy-build/mini-fsm/work")

  const clock = manualClock()
  const running = actor(withWork<Door>()(definition), { clock }).start()
  clock.advance(10)
  expect(running.get()).toEqual({ _tag: "closed" })
  running.stop()
})

test("the core rejects keyed work at definition time instead of ignoring it", () => {
  const definition = {
    initial: "closed",
    states: { open: {}, closed: {} },
    work: () => undefined,
  } as const
  // @ts-expect-error Keyed work requires the machine builder from /work.
  expect(() => machine<Door>()(definition)).toThrow("@understudy-build/mini-fsm/work")
})
