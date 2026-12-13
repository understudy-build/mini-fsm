import { expectTypeOf } from "vitest"

import { after, invoke, withWork, type MachineBuilder } from "../../src/work.ts"

const request = withWork({ after, invoke })
expectTypeOf(request).toEqualTypeOf<MachineBuilder<"after" | "invoke">>()

declare const enabled: boolean
const conditional = withWork(enabled ? { after, invoke } : { invoke })
expectTypeOf(conditional).toEqualTypeOf<MachineBuilder<"invoke">>()

const timer = { initial: "idle", states: { idle: { after: { ms: 1, to: "idle" } } } } as const
type Job = { state: { _tag: "idle" }; event: { _tag: "go" } }
request<Job>()(timer)
// @ts-expect-error Only features guaranteed to be present enable their declarations.
conditional<Job>()(timer)
// @ts-expect-error Wrong feature in the after slot.
withWork({ after: invoke })
// @ts-expect-error A misspelled feature must not be silently ignored.
withWork({ after, invok: invoke })
