import { replay, verify } from "../../src/verify.ts"
import { withWork, invoke, type StepRecord } from "../../src/work.ts"

const machine = withWork({ invoke })

type Balance = { _tag: "ready"; amount: number } | { _tag: "loading" }
type Request = { _tag: "load" } | { _tag: "debit"; amount: number }

const balance = machine<{ state: Balance; event: Request }>()({
  initial: { _tag: "ready", amount: 0 },
  states: {
    ready: {
      to: ["loading"],
      on: {
        load: () => ({ _tag: "loading" }),
        debit: (s, e) => ({ ...s, amount: s.amount - e.amount }),
      },
    },
    loading: {
      to: ["ready"],
      invoke: (task) =>
        task({
          run: async () => 10,
          done: (_, amount) => ({ _tag: "ready", amount }),
          fail: () => ({ _tag: "ready", amount: 0 }),
        }),
    },
  },
})

replay(balance, ["load", { trigger: { _tag: "done", result: 10 } }, { _tag: "debit", amount: 2 }])
// @ts-expect-error a debit is never a bare event
replay(balance, ["debit"])
// @ts-expect-error replay must infer event payloads from the machine alone
replay(balance, [{ _tag: "debit", amount: "2" }])
// @ts-expect-error a handwritten receipt must be a possible invoke result
replay(balance, [{ trigger: { _tag: "done", result: "10" } }])
// @ts-expect-error unknown event tags must not widen the machine's event union
replay(balance, ["credit"])
// @ts-expect-error a checkpoint needs the full state
replay(balance, { initial: { _tag: "ready" }, trace: [] })

declare const log: ReadonlyArray<StepRecord<Balance, Request>>
replay(balance, log)
const report = verify(balance, { events: ["load"], invokes: { loading: { done: [10] } } })
if (report._tag === "broken") replay(balance, report)
