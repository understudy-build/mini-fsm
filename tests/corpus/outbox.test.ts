// @vitest-environment happy-dom
import { afterEach, expect, onTestFinished, test, vi } from "vitest"

import { actor, type DepsOf, type OutputOf } from "../../src/index.ts"
import { outbox, type Draft } from "./outbox.ts"

type Message = Parameters<DepsOf<typeof outbox>["post"]>[0]
type Request = { message: Message; signal: AbortSignal; response: PromiseWithResolvers<void> }

const draft = (conversation: string, text = "Hello"): Draft => ({
  conversation,
  text,
  updatedAt: Date.now(),
})

const setup = () => {
  vi.useFakeTimers()
  const requests: Array<Request> = []
  const editor: Array<OutputOf<typeof outbox>> = []
  let mounted: string | undefined
  const visible = new Set<number>()
  const running = actor(outbox, {
    deps: {
      post: (message, signal) => {
        const response = Promise.withResolvers<void>()
        requests.push({ message, signal, response })
        return response.promise
      },
    },
    onOutput: (restore) => {
      const { draft: saved } = restore.message
      if (saved.conversation === mounted) editor.push(restore)
      else localStorage.setItem(saved.conversation, JSON.stringify(saved))
    },
  }).start()
  onTestFinished(() => running.stop())
  const mount = (conversation: string) => {
    mounted = conversation
    const leave = running.subscribe(({ held }) => {
      visible.clear()
      for (const { id, draft: heldDraft } of held) {
        if (heldDraft.conversation === conversation) visible.add(id)
      }
    })
    return () => {
      mounted = undefined
      visible.clear()
      leave()
    }
  }
  const finish = async ({ message, response }: Request, error?: Error) => {
    const drained = running.waitForStep(
      ({ step }) => "state" in step && !step.state.posts.some((post) => post.id === message.id),
    )
    if (error) response.reject(error)
    else response.resolve()
    await drained
  }
  return { running, send: running.send, requests, editor, mount, finish, visible }
}

const warns = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }))

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
})

test("Independent. Navigation leaves each conversation's deadline and request intact", () => {
  const { running, send, requests, mount, visible } = setup()
  const leaveA = mount("A")
  const a = draft("A")
  send({ _tag: "hold", draft: a })
  leaveA()
  vi.advanceTimersByTime(2_000)
  const leaveB = mount("B")
  const b = draft("B")
  send({ _tag: "hold", draft: b })
  expect(running.get().held.map((item) => item.draft)).toEqual([a, b])
  expect(warns()).toBe(true)
  vi.advanceTimersByTime(3_000)
  expect(requests.map((request) => request.message.draft)).toEqual([a])
  expect(warns()).toBe(true)
  expect(visible.size).toBe(1)
  leaveB()
  vi.advanceTimersByTime(2_000)
  expect(requests.map((request) => request.message.draft)).toEqual([a, b])
  expect(requests[0]!.signal.aborted).toBe(false)
  expect(warns()).toBe(false)
})

test("Undo. The global shortcut restores only the latest draft, even with no editor", () => {
  const { send, requests } = setup()
  const a = draft("A")
  send({ _tag: "hold", draft: a })
  vi.advanceTimersByTime(2_000)
  const b = draft("B")
  send({ _tag: "hold", draft: b })
  const undo = new KeyboardEvent("keydown", { key: "z", metaKey: true, cancelable: true })
  window.dispatchEvent(undo)
  expect(undo.defaultPrevented).toBe(true)
  expect(localStorage.getItem("B")).toBe(JSON.stringify(b))
  expect(localStorage.getItem("A")).toBeNull()
  vi.advanceTimersByTime(3_000)
  expect(requests.map((request) => request.message.draft)).toEqual([a])
  expect(warns()).toBe(false)
  vi.advanceTimersByTime(2_000)
  expect(requests).toHaveLength(1)
})

test("Ordered. A note flushes both replies and a failed draft returns once the queue drains", async () => {
  const { send, requests, editor, mount, finish } = setup()
  mount("A")
  const first = draft("A", "first")
  send({ _tag: "hold", draft: first })
  send({ _tag: "hold", draft: draft("A", "second") })
  send({ _tag: "note", draft: draft("A", "note") })
  expect(warns()).toBe(false)
  expect(requests.map((request) => request.message.draft)).toEqual([first])
  const error = new Error("offline")
  await finish(requests[0]!, error)
  expect(requests[1]!.message.draft.text).toBe("second")
  expect(requests).toHaveLength(2)
  expect(editor).toEqual([])
  await finish(requests[1]!)
  expect(requests[2]!.message.kind).toBe("note")
  expect(editor).toEqual([])
  await finish(requests[2]!)
  expect(editor).toMatchObject([{ message: { draft: first }, reason: { _tag: "failed", error } }])
  vi.advanceTimersByTime(5_000)
  expect(requests).toHaveLength(3)
})

test("Repeat. An edit timestamp alone cannot open a second undo window or delay the first", async () => {
  const { running, send, requests, finish } = setup()
  send({ _tag: "hold", draft: draft("A") })
  vi.advanceTimersByTime(4_000)
  send({ _tag: "hold", draft: draft("A") })
  vi.advanceTimersByTime(1_000)
  expect(requests).toHaveLength(1)
  const repeat = { _tag: "hold", draft: draft("A") } as const
  expect(running.can(repeat)).toBe(false)
  send(repeat)
  expect(warns()).toBe(false)
  await finish(requests[0]!)
  vi.advanceTimersByTime(5_000)
  expect(requests).toHaveLength(1)
  expect(running.can(repeat)).toBe(true)
})

test("Undo waits for its own posts only, and restores the captured text to the current editor", async () => {
  const { send, requests, editor, mount, finish } = setup()
  send({ _tag: "note", draft: draft("B") })
  send({ _tag: "note", draft: draft("A") })
  const original = { ...draft("A") }
  send({ _tag: "hold", draft: original })
  original.text = "replacement"
  send("undo")
  expect(localStorage.getItem("A")).toBeNull()
  mount("A")
  await finish(requests[1]!)
  expect(editor).toMatchObject([
    { message: { draft: { text: "Hello" } }, reason: { _tag: "undo" } },
  ])
  expect(requests[0]!.signal.aborted).toBe(false)
})

test("A note flushes only its conversation. Stop cancels the other hold and ignores a late failure", async () => {
  const { send, requests, running } = setup()
  send({ _tag: "hold", draft: draft("A") })
  send({ _tag: "hold", draft: draft("B") })
  send({ _tag: "note", draft: draft("B") })
  expect(requests.map((request) => request.message.draft.conversation)).toEqual(["B"])
  expect(warns()).toBe(true)
  const beforeStop = running.get()
  running.stop()
  expect(requests[0]!.signal.aborted).toBe(true)
  expect(warns()).toBe(false)
  requests[0]!.response.reject(new Error("late rejection"))
  await vi.advanceTimersByTimeAsync(5_000)
  expect(requests).toHaveLength(1)
  expect(running.get()).toEqual(beforeStop)
  expect(localStorage.getItem("B")).toBeNull()
})

// original/events/lanes.md. Notes enter their account queue immediately.
test("Independent. Different accounts start in parallel, with one active post per account", () => {
  const { send, requests } = setup()
  send({ _tag: "note", draft: draft("A", "A1") })
  send({ _tag: "note", draft: draft("A", "A2") })
  send({ _tag: "note", draft: draft("B", "B1") })
  expect(requests.map(({ message }) => message.draft.text)).toEqual(["A1", "B1"])
})

test("Failure. Rejecting the first post still starts the second", async () => {
  const { send, requests, finish } = setup()
  send({ _tag: "note", draft: draft("A", "A1") })
  send({ _tag: "note", draft: draft("A", "A2") })
  await finish(requests[0]!, new Error("quota"))
  expect(requests.map(({ message }) => message.draft.text)).toEqual(["A1", "A2"])
})

test("Evict. The current head owns the work, so an old idle deadline cannot bypass it", async () => {
  const { send, requests, finish } = setup()
  send({ _tag: "note", draft: draft("A", "A1") })
  send({ _tag: "note", draft: draft("A", "A2") })
  await finish(requests[0]!)
  vi.advanceTimersByTime(1_000)
  send({ _tag: "note", draft: draft("A", "A3") })
  expect(requests.map(({ message }) => message.draft.text)).toEqual(["A1", "A2"])
  await finish(requests[1]!)
  expect(requests.map(({ message }) => message.draft.text)).toEqual(["A1", "A2", "A3"])
})
