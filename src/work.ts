import { configure } from "./activities.ts"
import { build, type Builder } from "./machine.ts"
import type { MachineSpec } from "./types.ts"

export * from "./index.ts"

/** Define a machine that owns requests, subscriptions or timers. */
export const machine = <Spec extends MachineSpec>(): Builder<Spec> => build<Spec>(configure)
