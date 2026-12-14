import { expectTypeOf } from "vitest"

import { machine } from "../../src/index.ts"

type Route = { _tag: "a" } | { _tag: "b" } | { _tag: "c" }
const route = machine<{ state: Route; event: { _tag: "go" } }>()
declare const enabled: boolean

const local = route({
  initial: "a",
  states: { a: { to: "b", on: { go: enabled ? "b" : undefined } }, b: {}, c: {} },
})
const result = local.transition({ _tag: "a" }, "go")
expectTypeOf<"ignored" | "entered">().toExtend<typeof result._tag>()
// @ts-expect-error An absent handler produces an ignored step without outputs.
void result.outputs
if ("state" in result) expectTypeOf(result.state._tag).toExtend<"a" | "b">()

const override = route({
  initial: "a",
  on: { go: { from: ["a"], handle: "a" } },
  states: { a: { to: "b", on: { go: enabled ? "b" : undefined } }, b: {}, c: {} },
})
const fallback = override.transition({ _tag: "a" }, "go")
expectTypeOf<"stayed">().toExtend<typeof fallback._tag>()

const shared = route({
  initial: "a",
  on: { go: enabled ? { from: ["a"], handle: "b" } : undefined },
  states: { a: { to: "b" }, b: {}, c: {} },
})
const maybe = shared.transition({ _tag: "a" }, "go")
expectTypeOf<"ignored" | "entered">().toExtend<typeof maybe._tag>()

const absent = route({
  initial: "a",
  on: { go: undefined },
  states: { a: { to: "b", on: { go: undefined } }, b: {}, c: {} },
})
const ignored = absent.transition({ _tag: "a" }, "go")
expectTypeOf<"ignored">().toExtend<typeof ignored._tag>()

route({
  initial: "a",
  // @ts-expect-error Inferring the whole shared entry must still reject misspelled options.
  on: { go: { from: ["a"], handle: "b", reset: true } },
  states: { a: { to: "b" }, b: {}, c: {} },
})
