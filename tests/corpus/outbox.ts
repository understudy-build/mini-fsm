import { withWork, work, type Emit } from "../../src/work.ts"

const machine = withWork({ work })

// communications/outbox.md. IDs identify local attempts, never remote delivery.
export type Draft = {
  readonly conversation: string
  readonly text: string
  readonly updatedAt: number
}

type Reply = { readonly id: number; readonly kind: "reply"; readonly draft: Draft }
type Message = Reply | { readonly id: number; readonly kind: "note"; readonly draft: Draft }
type Restore = {
  readonly _tag: "restore"
  readonly message: Message
  readonly reason: { readonly _tag: "undo" } | { readonly _tag: "failed"; readonly error: unknown }
}

type Outbox = {
  readonly _tag: "open"
  readonly next: number
  readonly held: ReadonlyArray<Reply>
  readonly posts: ReadonlyArray<Message>
  readonly waiting: ReadonlyArray<Restore>
}

// Both undo and post failures restore in order, once that conversation drains.
const release = (state: Outbox, emit: Emit<Restore>): Outbox => {
  const busy = new Set(state.posts.map(({ draft }) => draft.conversation))
  const waiting: Array<Restore> = []
  for (const restore of state.waiting) {
    if (busy.has(restore.message.draft.conversation)) waiting.push(restore)
    else emit(restore)
  }
  return { ...state, waiting }
}

export const outbox = machine<{
  state: Outbox
  event:
    | { readonly _tag: "hold"; readonly draft: Draft }
    | { readonly _tag: "note"; readonly draft: Draft }
    | { readonly _tag: "undo"; readonly id?: number }
  internal:
    | { readonly _tag: "expire"; readonly id: number }
    | {
        readonly _tag: "settle"
        readonly id: number
        readonly result:
          | { readonly _tag: "sent" }
          | { readonly _tag: "failed"; readonly error: unknown }
      }
  output: Restore
  deps: { readonly post: (message: Message, signal: AbortSignal) => Promise<void> }
}>()({
  initial: { _tag: "open", next: 1, held: [], posts: [], waiting: [] },
  states: {
    open: {
      to: [],
      on: {
        hold: (state, { draft }) => {
          const duplicate = (item: Message) =>
            item.kind === "reply" &&
            item.draft.conversation === draft.conversation &&
            item.draft.text === draft.text
          if (state.held.some(duplicate) || state.posts.some(duplicate)) return undefined
          return {
            ...state,
            next: state.next + 1,
            held: [...state.held, { kind: "reply", id: state.next, draft: { ...draft } }],
          }
        },
        undo: (state, { id }, emit) => {
          const message = id === undefined ? state.held.at(-1) : state.held.find((m) => m.id === id)
          if (!message) return undefined
          return release(
            {
              ...state,
              held: state.held.filter((m) => m !== message),
              waiting: [...state.waiting, { _tag: "restore", message, reason: { _tag: "undo" } }],
            },
            emit,
          )
        },
        expire: (state, { id }) => {
          const message = state.held.find((m) => m.id === id)
          if (!message) return undefined
          return {
            ...state,
            held: state.held.filter((m) => m !== message),
            posts: [...state.posts, message],
          }
        },
        note: (state, { draft }) => {
          const here = (m: Message) => m.draft.conversation === draft.conversation
          return {
            ...state,
            next: state.next + 1,
            held: state.held.filter((m) => !here(m)),
            posts: [
              ...state.posts,
              ...state.held.filter(here),
              { kind: "note", id: state.next, draft: { ...draft } },
            ],
          }
        },
        settle: (state, { id, result }, emit) => {
          const message = state.posts.find((m) => m.id === id)
          if (!message) return undefined
          return release(
            {
              ...state,
              posts: state.posts.filter((m) => m !== message),
              waiting:
                result._tag === "sent"
                  ? state.waiting
                  : [...state.waiting, { _tag: "restore", message, reason: result }],
            },
            emit,
          )
        },
      },
    },
  },
  work: ({ held, posts }, { run, after, task }) => {
    if (held.length > 0) {
      run("undo", ({ signal, send }) => {
        window.addEventListener("beforeunload", (event) => event.preventDefault(), { signal })
        window.addEventListener(
          "keydown",
          (event) => {
            if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key === "z") {
              event.preventDefault()
              send("undo")
            }
          },
          { signal },
        )
      })
    }
    for (const { id } of held) {
      after(`hold:${id}`, { ms: 5_000, event: { _tag: "expire", id } })
    }

    // Only the first outstanding message per conversation owns a request.
    const busy = new Set<string>()
    for (const message of posts) {
      const { id, draft } = message
      if (busy.has(draft.conversation)) continue
      busy.add(draft.conversation)
      task(id, {
        run: ({ deps, signal }) => deps.post(message, signal),
        done: () => ({ _tag: "settle", id, result: { _tag: "sent" } }),
        fail: (error) => ({ _tag: "settle", id, result: { _tag: "failed", error } }),
      })
    }
  },
})
