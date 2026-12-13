import { configure, type Features } from "./activities.ts"
import { build, type Builder } from "./machine.ts"
import type { MachineSpec } from "./types.ts"

export * from "./index.ts"
export { after } from "./after.ts"
export { effect } from "./effect.ts"
export { invoke } from "./invoke.ts"
export { work } from "./reconcile.ts"

type Enabled<F> = {
  [K in keyof Features]-?: [F] extends [Required<Pick<Features, K>>] ? K : never
}[keyof Features]

type Disabled<Keys extends keyof Features, Allowed> = {
  readonly [K in Exclude<Keys, Allowed>]?: never
}

/** A reusable machine constructor restricted to the selected activities. */
export type MachineBuilder<Allowed extends keyof Features> = <
  Spec extends MachineSpec,
>() => Builder<
  Spec,
  Disabled<"effect" | "work", Allowed> & {
    readonly states: {
      readonly [K in Spec["state"]["_tag"]]: Disabled<"invoke" | "after" | "effect", Allowed>
    }
  }
>

/** Select the activities this builder can use, e.g. `const machine = withWork({ after, invoke })`. */
export const withWork = <const F extends Features>(
  features: F & Record<Exclude<keyof F, keyof Features>, never>,
): MachineBuilder<Enabled<F>> => {
  // A builder owns its selection even if a caller reuses the options object.
  const selected = { ...features }
  return <Spec extends MachineSpec>() => build<Spec>((input) => configure(selected, input))
}
