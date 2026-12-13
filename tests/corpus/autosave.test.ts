import { expect, test } from "vitest"

import { manualClock } from "../../src/verify.ts"
import { actor, withWork, invoke, work, type OutputOf, type StateOf } from "../../src/work.ts"

const machine = withWork({ invoke, work })

// autosave/new-document.md and autosave/queued-document.md, one writer per editor.
// Capture the whole draft at debounce. Resolve create/update only on reaching the queue head.
type Draft = { revision: number; text: string; visibility: "private" | "public" }
type Document = { _tag: "new" } | { _tag: "saved"; id: string; draft: Draft }
type Write = { _tag: "create"; draft: Draft } | { _tag: "update"; id: string; draft: Draft }
type Editor = {
  draft: Draft
  document: Document
  pending: readonly Draft[]
} & ({ _tag: "editing" } | { _tag: "failed"; error: unknown })

const dirty = (state: Editor) => {
  const last =
    state.pending.at(-1) ?? (state.document._tag === "saved" ? state.document.draft : undefined)
  return state.draft.text.length > 0 && last?.revision !== state.draft.revision
}

const editor = machine<{
  state: Editor
  event:
    | { _tag: "type"; text: string }
    | { _tag: "publish" }
    | { _tag: "flush" }
    | { _tag: "retry" }
  internal: { _tag: "saved"; id: string } | { _tag: "failed"; error: unknown }
  deps: { write: (request: Write, signal: AbortSignal) => Promise<string> }
}>()({
  initial: {
    _tag: "editing",
    document: { _tag: "new" },
    draft: { revision: 0, text: "", visibility: "private" },
    pending: [],
  },
  states: {
    editing: {
      to: ["failed"],
      on: {
        type: (s, { text }) => ({
          ...s,
          draft: { ...s.draft, text, revision: s.draft.revision + 1 },
        }),
        publish: (s) => ({
          ...s,
          draft: { ...s.draft, visibility: "public", revision: s.draft.revision + 1 },
        }),
        flush: (s) => (dirty(s) ? { ...s, pending: [...s.pending, s.draft] } : undefined),
        saved: (s, { id }) => {
          const [draft, ...pending] = s.pending
          return draft ? { ...s, document: { _tag: "saved", id, draft }, pending } : undefined
        },
        failed: (s, { error }) => ({ ...s, _tag: "failed", error }),
      },
    },
    failed: {
      to: ["editing"],
      on: {
        retry: ({ document, draft, pending }) => ({ _tag: "editing", document, draft, pending }),
      },
    },
  },
  work: (s, { after, task }) => {
    if (s._tag === "failed") return
    if (dirty(s)) after(`idle:${s.draft.revision}`, { ms: 2_000, event: "flush" })
    const [draft] = s.pending
    if (!draft) return
    const request: Write =
      s.document._tag === "new"
        ? { _tag: "create", draft }
        : { _tag: "update", id: s.document.id, draft }
    task(draft.revision, {
      run: ({ deps, signal }) => deps.write(request, signal),
      done: (id) => ({ _tag: "saved", id }),
      fail: (error) => ({ _tag: "failed", error }),
    })
  },
})

const edit = () => {
  const clock = manualClock()
  const writes: Array<Write & { response: PromiseWithResolvers<string> }> = []
  const running = actor(editor, {
    clock,
    deps: {
      write: (request) => {
        const response = Promise.withResolvers<string>()
        writes.push({ ...request, response })
        return response.promise
      },
    },
  }).start()
  const accept = async (index: number) => {
    const saved = running.waitForStep(
      ({ trigger }) => trigger._tag === "event" && trigger.event._tag === "saved",
    )
    writes[index]!.response.resolve("doc")
    await saved
  }
  return {
    running,
    writes,
    accept,
    clock,
    type: (text: string) => running.send({ _tag: "type", text }),
  }
}

test.each(["Overlap", "Captured", "Sequential"])(
  "%s. Later revisions always use the ID returned by the first create",
  async (mode) => {
    const { running, writes, accept, clock, type } = edit()
    type("A")
    clock.advance(2_000)
    if (mode === "Sequential") await accept(0)
    type("B")
    if (mode === "Captured") await accept(0)
    clock.advance(2_000)
    expect(writes).toHaveLength(mode === "Overlap" ? 1 : 2)
    if (mode === "Overlap") await accept(0)
    expect(writes).toMatchObject([
      { _tag: "create", draft: { text: "A" } },
      { _tag: "update", id: "doc", draft: { text: "B" } },
    ])
    expect(running.get().document).toMatchObject({ _tag: "saved", draft: { text: "A" } })
    await accept(1)
    expect(running.get()).toMatchObject({ document: { draft: { text: "B" } }, pending: [] })
    running.stop()
  },
)

test("Queue. Every elapsed debounce produces an ordered write, even during creation", async () => {
  const { running, writes, accept, clock, type } = edit()
  for (const text of ["A", "B", "C"]) {
    type(text)
    clock.advance(2_000)
  }
  expect(writes).toHaveLength(1)
  expect(running.get().pending).toHaveLength(3)
  await accept(0)
  await accept(1)
  await accept(2)
  expect(writes.map((w) => w.draft.text)).toEqual(["A", "B", "C"])
  expect(running.get().pending).toEqual([])
  running.stop()
})

test("Extras. Text and visibility travel in the same revision", async () => {
  const { running, writes, accept, clock, type } = edit()
  type("A")
  running.send("publish")
  clock.advance(2_000)
  expect(writes[0]!.draft).toMatchObject({ text: "A", visibility: "public" })
  await accept(0)
  expect(running.get().document).toMatchObject({ draft: running.get().draft })
  running.stop()
})

test("Flush. A forced write before the debounce consumes that revision", async () => {
  const { running, writes, accept, clock, type } = edit()
  type("A")
  running.send("flush")
  await accept(0)
  clock.advance(2_000)
  expect(writes).toHaveLength(1)
  expect(running.can("flush")).toBe(false)
  running.stop()
})

test("A failure pauses the queue until an explicit retry of the same revision", async () => {
  const { running, writes, accept, type } = edit()
  type("A")
  running.send("flush")
  const error = new Error("offline")
  writes[0]!.response.reject(error)
  expect((await running.waitFor("failed")).error).toBe(error)
  expect(writes).toHaveLength(1)
  running.send("retry")
  expect(writes[1]!.draft).toBe(writes[0]!.draft)
  await accept(1)
  running.stop()
})

// autosave/branding.md. A preview uses exclusion and keeps the accepted write through unmount.
type Alignment = "left" | "center" | "right"
const branding = machine<{
  state:
    | { _tag: "ready"; saved: Alignment }
    | { _tag: "saving"; saved: Alignment; preview: Alignment }
  event: { _tag: "choose"; value: Alignment }
  output: { _tag: "success" } | { _tag: "error"; error: unknown }
  deps: { write: (value: Alignment) => Promise<void>; refresh: () => Promise<Alignment> }
}>()({
  initial: { _tag: "ready", saved: "left" },
  states: {
    ready: {
      to: ["saving"],
      on: {
        choose: (s, { value }) =>
          s.saved === value ? undefined : { ...s, _tag: "saving", preview: value },
      },
    },
    saving: {
      to: ["ready"],
      detached: true,
      invoke: (task) =>
        task({
          run: async ({ preview }, { deps }) => {
            await deps.write(preview)
            return deps.refresh()
          },
          done: (_, saved, emit) => {
            emit({ _tag: "success" })
            return { _tag: "ready", saved }
          },
          fail: ({ saved }, error, emit) => {
            emit({ _tag: "error", error })
            return { _tag: "ready", saved }
          },
        }),
    },
  },
})

const align = () => {
  const writes: Alignment[] = []
  const notices: OutputOf<typeof branding>[] = []
  const write = Promise.withResolvers<void>()
  const refresh = Promise.withResolvers<Alignment>()
  const running = actor(branding, {
    deps: {
      write: (v) => {
        writes.push(v)
        return write.promise
      },
      refresh: () => refresh.promise,
    },
    onOutput: (notice, meta) => {
      if (meta.subscribed) notices.push(notice)
    },
  })
  let screen: StateOf<typeof branding> = running.initial
  const unmount = running.subscribe((s) => {
    screen = s
  })
  running.send({ _tag: "choose", value: "center" })
  return { running, writes, notices, write, refresh, unmount, view: () => screen }
}

test("Fast. Lock the preview until both write and refresh finish", async () => {
  const { running, writes, notices, write, refresh, view } = align()
  running.send({ _tag: "choose", value: "right" })
  expect(writes).toEqual(["center"])
  write.resolve()
  await write.promise
  expect(view()).toMatchObject({ _tag: "saving", preview: "center" })
  refresh.resolve("center")
  expect((await running.waitFor("ready")).saved).toBe("center")
  expect(notices).toEqual([{ _tag: "success" }])
})

test("Failure. Roll back the optimistic alignment and allow another choice", async () => {
  const { running, write, notices } = align()
  const error = new Error("declined")
  write.reject(error)
  expect((await running.waitFor("ready")).saved).toBe("left")
  expect(running.can({ _tag: "choose", value: "center" })).toBe(true)
  expect(notices).toEqual([{ _tag: "error", error }])
})

test("Switch. A write finishes after unmount without notifying another editor", async () => {
  const { running, write, refresh, notices, unmount } = align()
  unmount()
  write.resolve()
  refresh.resolve("center")
  expect((await running.waitFor("ready")).saved).toBe("center")
  expect(notices).toEqual([])
})
