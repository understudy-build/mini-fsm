import { withWork, effect } from "../src/work.ts"

const machine = withWork({ effect })

export type State =
  | { readonly _tag: "idle" }
  | { readonly _tag: "loading"; readonly query: string }
  | { readonly _tag: "success"; readonly query: string; readonly items: ReadonlyArray<string> }
  | { readonly _tag: "failure"; readonly query: string; readonly error: string }

export type Event =
  | { readonly _tag: "search"; readonly query: string }
  | { readonly _tag: "resolve"; readonly items: ReadonlyArray<string> }
  | { readonly _tag: "reject"; readonly error: string }

const parseItems = (json: unknown): ReadonlyArray<string> => {
  if (Array.isArray(json) && json.every((item) => typeof item === "string")) return json
  throw new Error("Malformed response")
}

export const searchMachine = machine<{ state: State; event: Event }>()({
  initial: "idle",
  on: {
    search: {
      from: "*",
      handle: (_, event) => ({ _tag: "loading", query: event.query }),
    },
  },
  states: {
    idle: { to: "loading" },
    loading: {
      to: ["success", "failure"],
      on: {
        resolve: (state, event) => ({ _tag: "success", query: state.query, items: event.items }),
        reject: (state, event) => ({ _tag: "failure", query: state.query, error: event.error }),
      },
      // A new query restarts the request; leaving `loading` aborts it and drops its error.
      effect: {
        resetOn: "search",
        start: async (state, { send, signal }) => {
          const response = await fetch(`/search?q=${encodeURIComponent(state.query)}`, { signal })
          send({ _tag: "resolve", items: parseItems(await response.json()) })
        },
        catch: (error) => ({ _tag: "reject", error: String(error) }),
      },
    },
    success: { to: "loading" },
    failure: { to: "loading" },
  },
})
