// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, expect, test } from "vitest"

import { useMachine } from "../../src/adapters/react.ts"
import { manualClock } from "../../src/verify.ts"
import { actor, withWork, after, work, type DepsOf } from "../../src/work.ts"

const machine = withWork({ after, work })

afterEach(cleanup)

// communications/typing.md. The signal spans a burst. Only the inactivity timer restarts.
const sender = machine<{
  state: { _tag: "idle" } | { _tag: "typing" }
  event: { _tag: "input" }
  deps: { announce: (signal: "start" | "stop") => Promise<void> }
}>()({
  initial: { _tag: "idle" },
  states: {
    idle: { to: ["typing"], on: { input: () => ({ _tag: "typing" }) } },
    typing: {
      to: ["idle"],
      on: { input: () => ({ _tag: "typing" }) },
      after: { resetOn: "input", ms: 3_000, to: () => ({ _tag: "idle" }) },
    },
  },
  work: (s, { run }) => {
    if (s._tag === "typing")
      run("presence", ({ deps }) => {
        void deps.announce("start").catch(() => {})
        return () => deps.announce("stop").catch(() => {})
      })
  },
})

const compose = (service?: DepsOf<typeof sender>["announce"]) => {
  const clock = manualClock()
  const signals: string[] = []
  const Editor = () => {
    const { state, send } = useMachine(sender, {
      clock,
      deps: {
        announce: async (signal) => {
          signals.push(signal)
          await service?.(signal)
        },
      },
    })
    return (
      <form>
        <textarea aria-label="Message" defaultValue="Restored" onInput={() => send("input")} />
        <button type="reset">Reset</button>
        <output>{state._tag}</output>
      </form>
    )
  }
  const { unmount } = render(
    <StrictMode>
      <Editor />
    </StrictMode>,
  )
  const message = screen.getByRole("textbox", { name: "Message" })
  return {
    signals,
    unmount,
    type: (value: string) => fireEvent.input(message, { target: { value } }),
    advance: (ms: number) => act(() => clock.advance(ms)),
  }
}

test("Burst. Repeated typing moves the idle deadline without repeating the announcement", () => {
  const { type, signals, advance } = compose()
  type("hi")
  advance(2_000)
  type("hi!")
  advance(1_000)
  expect(signals).toEqual(["start"])
  expect(screen.getByRole("status").textContent).toBe("typing")
  advance(2_000)
  expect(screen.getByRole("status").textContent).toBe("idle")
  type("hello")
  expect(signals).toEqual(["start", "stop", "start"])
})

test("Unmount. Teardown sends exactly one stop", () => {
  const { type, signals, advance, unmount } = compose()
  type("hi")
  unmount()
  advance(3_000)
  expect(signals).toEqual(["start", "stop"])
})

test("Failure. A declined announcement neither retries nor suppresses stop", async () => {
  const refused = Promise.reject(new Error("offline"))
  const { type, signals, advance } = compose((signal) =>
    signal === "start" ? refused : Promise.resolve(),
  )
  type("a")
  await refused.catch(() => {})
  advance(1_000)
  type("ab")
  advance(1_000)
  type("abc")
  expect(signals).toEqual(["start"])
  advance(3_000)
  expect(signals).toEqual(["start", "stop"])
  expect(screen.getByRole("status").textContent).toBe("idle")
})

test("Restore. Programmatic changes produce no keyboard announcements", () => {
  const { signals } = compose()
  const message = screen.getByRole<HTMLTextAreaElement>("textbox")
  expect(message.value).toBe("Restored")
  message.value = "Snippet"
  message.value = ""
  fireEvent.click(screen.getByRole("button", { name: "Reset" }))
  expect(message.value).toBe("Restored")
  expect(signals).toEqual([])
})

// widget/typing.md. Human and automated activity can overlap.
const receiver = machine<{
  state: {
    _tag: "chat"
    bottom: boolean
    human: boolean
    automated: boolean
    last: "visitor" | "agent"
  }
  event:
    | { _tag: "typing" }
    | { _tag: "reply" }
    | { _tag: "automate" }
    | { _tag: "automatedReply" }
    | { _tag: "read" }
  output: { _tag: "scroll"; behavior: "smooth" }
}>()({
  initial: { _tag: "chat", bottom: true, human: false, automated: false, last: "visitor" },
  states: {
    chat: {
      to: [],
      on: {
        typing: (s, _, emit) => {
          if (!s.human && s.bottom && s.last === "visitor")
            emit({ _tag: "scroll", behavior: "smooth" })
          return { ...s, human: true }
        },
        reply: (s) => ({ ...s, last: "agent", human: false }),
        automate: (s) => ({ ...s, automated: true }),
        automatedReply: (s) => ({ ...s, last: "agent", automated: false }),
        read: (s) => ({ ...s, bottom: false }),
      },
      after: {
        resetOn: "typing",
        ms: (s) => (s.human ? 4_000 : undefined),
        to: (s) => ({ ...s, human: false }),
      },
    },
  },
})

const read = () => {
  const clock = manualClock()
  const scrolls: string[] = []
  const running = actor(receiver, {
    clock,
    onOutput: (output) => scrolls.push(output.behavior),
  }).start()
  return { clock, scrolls, ...running }
}

test("Renew. Another typing signal keeps the indicator visible through 4 s, expiring at 7 s", () => {
  const { clock, send, get, scrolls } = read()
  send("typing")
  clock.advance(3_000)
  send("typing")
  clock.advance(1_000)
  expect(get().human).toBe(true)
  expect(scrolls).toEqual(["smooth"])
  clock.advance(3_000)
  expect(get().human).toBe(false)
})

test("Reply. A human message clears the pending timer immediately", () => {
  const { clock, send, get } = read()
  send("typing")
  clock.advance(1_000)
  send("reply")
  expect(get().human).toBe(false)
  expect(clock.pending).toBe(0)
})

test("Mixed. An automated message changes only its own indicator", () => {
  const { clock, send, get } = read()
  send("typing")
  send("automate")
  expect(get()).toMatchObject({ automated: true, human: true })
  send("automatedReply")
  expect(get()).toMatchObject({ automated: false, human: true })
  clock.advance(4_000)
  expect(get().human).toBe(false)
})

test("Reading. Typing cannot pull the reader to the bottom", () => {
  const { send, get, scrolls, stop } = read()
  send("read")
  send("typing")
  expect(get().human).toBe(true)
  expect(scrolls).toEqual([])
  stop()
})
