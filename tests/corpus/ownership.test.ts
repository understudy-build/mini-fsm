import { expect, test } from "vitest"

import * as f from "../../src/index.ts"
import { manualClock } from "../../src/verify.ts"

// original/supervision/watchers.md
type Board = { readonly game: string; readonly score: number }
const dashboard = f.machine<{
  state: { _tag: "live"; boards: readonly Board[] }
  event: { _tag: "show"; games: readonly string[] }
  internal: { _tag: "score"; game: string; score: number }
  deps: { watch: (game: string, update: (score: number) => void) => f.Cleanup | Promise<f.Cleanup> }
}>()({
  initial: {
    _tag: "live",
    boards: [
      { game: "A", score: 0 },
      { game: "B", score: 0 },
    ],
  },
  states: {
    live: {
      to: [],
      on: {
        show: ({ boards }, { games }) => ({
          _tag: "live",
          boards: games.map((game) => boards.find((b) => b.game === game) ?? { game, score: 0 }),
        }),
        score: ({ boards }, { game, score }) => ({
          _tag: "live",
          boards: boards.map((b) => (b.game === game ? { game, score } : b)),
        }),
      },
    },
  },
  use: f.work(({ boards }, { run }) => {
    for (const { game } of boards) {
      run(game, ({ deps, send }) =>
        deps.watch(game, (score) => send({ _tag: "score", game, score })),
      )
    }
  }),
})

const games = (...ids: string[]) => ({ _tag: "show" as const, games: ids })
const start = () => {
  const streams: Array<{
    game: string
    update: (score: number) => void
    closing: boolean
    closed: PromiseWithResolvers<void>
  }> = []
  const running = f
    .actor(dashboard, {
      deps: {
        watch: (game, update) => {
          const stream = { game, update, closing: false, closed: Promise.withResolvers<void>() }
          streams.push(stream)
          return () => {
            stream.closing = true
            return stream.closed.promise
          }
        },
      },
    })
    .start()
  return { streams, running }
}

test("Change. A stays live, B leaves, C starts once, and B can no longer publish", () => {
  const { streams, running } = start()
  streams[0]!.update(10)
  running.send(games("C", "A"))
  streams[1]!.closed.resolve()
  streams[1]!.update(8)
  expect(streams.map((s) => [s.game, s.closing])).toEqual([
    ["A", false],
    ["B", true],
    ["C", false],
  ])
  expect(running.get().boards).toEqual([
    { game: "C", score: 0 },
    { game: "A", score: 10 },
  ])
  running.stop()
})

test("Rejoin. Completing a former close cannot deregister the current stream", async () => {
  const { streams, running } = start()
  running.send(games("A"))
  running.send(games("A", "B"))
  streams[1]!.closed.resolve()
  await streams[1]!.closed.promise
  running.stop()
  expect(streams.map((s) => s.closing)).toEqual([true, true, true])
})

test("Late. A replacement with the same game ID has its own right to publish", () => {
  const { streams, running } = start()
  running.send(games("A"))
  running.send(games("A", "B"))
  streams[2]!.update(12)
  streams[1]!.update(8)
  expect(running.get().boards[1]).toEqual({ game: "B", score: 12 })
  running.stop()
})

test("Duplicate keys fail before the previous streams, subscribers or storage change", () => {
  const { streams, running } = start()
  const snapshots: string[][] = []
  running.subscribe(({ boards }) => snapshots.push(boards.map((board) => board.game)))
  expect(() => running.send(games("C", "C"))).toThrow('Duplicate work key "C" in "live"')
  expect(snapshots).toEqual([["A", "B"]])
  expect(streams.map((s) => s.closing)).toEqual([false, false])
  streams[1]!.update(2)
  expect(running.get().boards[1]?.score).toBe(2)
  running.stop()
})

test("Late startup still releases its resource and one failed teardown does not skip the next", async () => {
  const closed: string[] = []
  const errors: unknown[] = []
  const startup = Promise.withResolvers<f.Cleanup>()
  const failure = new Error("release failed")
  const watch: f.DepsOf<typeof dashboard>["watch"] = (game) =>
    game === "C"
      ? startup.promise
      : () => {
          closed.push(game)
          if (game === "A") throw failure
        }
  const running = f
    .actor(dashboard, {
      deps: { watch },
      onError: (error) => errors.push(error),
    })
    .start()
  running.send(games("A", "B", "C"))
  expect(() => running.stop()).toThrow(failure)
  running.stop()
  startup.resolve(() => {
    closed.push("C")
  })
  await startup.promise
  expect(closed).toEqual(["A", "B", "C"])
  expect(errors).toEqual([])
})

// original/events/readers.md. Subscriber lifetime supplies the reference count.
const image = f.machine<{
  state: { _tag: "pending" } | { _tag: "ready"; url: string } | { _tag: "failed"; error: unknown }
  event: never
  internal: { _tag: "loaded"; url: string } | { _tag: "error"; error: unknown }
  deps: { load: (signal: AbortSignal) => Promise<string> }
}>()({
  initial: { _tag: "pending" },
  states: {
    pending: {
      to: ["ready", "failed"],
      on: {
        loaded: (_, { url }) => ({ _tag: "ready", url }),
        error: (_, { error }) => ({ _tag: "failed", error }),
      },
    },
    ready: { to: [] },
    failed: { to: [] },
  },
  use: f.work((state, { task }) => {
    if (state._tag === "pending")
      task("image", {
        run: ({ deps, signal }) => deps.load(signal),
        done: (url) => ({ _tag: "loaded", url }),
        fail: (error) => ({ _tag: "error", error }),
      })
  }),
})

const download = () => {
  const requests: Array<{ signal: AbortSignal; result: PromiseWithResolvers<string> }> = []
  const running = f.actor(image, {
    deps: {
      load: (signal) => {
        const result = Promise.withResolvers<string>()
        requests.push({ signal, result })
        return result.promise
      },
    },
  })
  return { running, requests }
}

test("Share. Only the remaining reader sees the result of the one request", async () => {
  const { running, requests } = download()
  const seen: string[] = []
  const close = running.subscribe((s) => seen.push("A:" + s._tag))
  running.subscribe((s) => seen.push("B:" + s._tag))
  close()
  expect(requests).toHaveLength(1)
  expect(requests[0]!.signal.aborted).toBe(false)
  requests[0]!.result.resolve("image.png")
  expect((await running.waitFor("ready")).url).toBe("image.png")
  expect(seen).toEqual(["A:pending", "B:pending", "B:ready"])
  running.stop()
})

test("Abort. The last reader leaving cancels the download", () => {
  const { running, requests } = download()
  running.subscribe(() => {})()
  expect(requests[0]!.signal.aborted).toBe(true)
})

test("Reuse. Old rejection cannot release the new request or start a third", async () => {
  const { running, requests } = download()
  running.subscribe(() => {})()
  running.subscribe(() => {})
  requests[0]!.result.reject(new Error("cancelled"))
  await requests[0]!.result.promise.catch(() => {})
  running.subscribe(() => {})
  expect(requests).toHaveLength(2)
  expect(running.get()).toEqual({ _tag: "pending" })
  requests[1]!.result.resolve("replacement")
  expect((await running.waitFor("ready")).url).toBe("replacement")
  running.stop()
})

// original/supervision/extensions.md. Each child owns its retry counter and timers.
type Process =
  | { _tag: "running"; crashes: number }
  | { _tag: "waiting"; crashes: number }
  | { _tag: "disabled" }
const extension = f.machine<{
  state: Process
  event: never
  internal: { _tag: "crash" }
  output: { _tag: "disabled" }
  deps: { launch: (onCrash: () => void) => f.Cleanup }
}>()({
  initial: { _tag: "running", crashes: 0 },
  states: {
    running: {
      to: ["waiting", "disabled"],
      on: {
        crash: ({ crashes }, _, emit) => {
          if (crashes < 2) return { _tag: "waiting", crashes: crashes + 1 }
          emit({ _tag: "disabled" })
          return { _tag: "disabled" }
        },
      },
      use: f.after(
        (s) => (s.crashes ? 60_000 : undefined),
        () => ({ _tag: "running", crashes: 0 }),
      ),
    },
    waiting: {
      to: ["running"],
      use: f.after(
        (s) => s.crashes * 1_000,
        (s) => ({ ...s, _tag: "running" }),
      ),
    },
    disabled: { to: [] },
  },
  use: f.work((s, { run }) => {
    if (s._tag === "running") run("process", ({ deps, send }) => deps.launch(() => send("crash")))
  }),
})

const host = f.machine<{
  state: { _tag: "open"; enabled: readonly string[] }
  event: { _tag: "disable"; name: string }
  internal: { _tag: "exhausted"; name: string }
  output: { _tag: "warn"; name: string }
  deps: { launch: (name: string, onCrash: () => void) => f.Cleanup }
}>()({
  initial: { _tag: "open", enabled: ["A", "B"] },
  states: {
    open: {
      to: [],
      on: {
        disable: (s, { name }) => ({ ...s, enabled: s.enabled.filter((id) => id !== name) }),
        exhausted: (s, { name }, emit) => {
          emit({ _tag: "warn", name })
          return { ...s, enabled: s.enabled.filter((id) => id !== name) }
        },
      },
    },
  },
  use: f.work(({ enabled }, { run }) => {
    for (const name of enabled) {
      run(
        name,
        ({ deps, send, clock }) =>
          f
            .actor(extension, {
              clock,
              deps: { launch: (onCrash) => deps.launch(name, onCrash) },
              onOutput: () => send({ _tag: "exhausted", name }),
            })
            .start().stop,
      )
    }
  }),
})

const editor = () => {
  const clock = manualClock()
  const warnings: string[] = []
  const processes: Array<{ name: string; crash: () => void; stopped: boolean }> = []
  const running = f
    .actor(host, {
      clock,
      deps: {
        launch: (name, crash) => {
          const process = { name, crash, stopped: false }
          processes.push(process)
          return () => {
            process.stopped = true
          }
        },
      },
      onOutput: ({ name }) => warnings.push(name),
    })
    .start()
  return { running, clock, processes, warnings }
}

test("Budget. Disabling A after three consecutive crashes leaves B alone", () => {
  const { running, clock, processes, warnings } = editor()
  processes[0]!.crash()
  clock.advance(1_000)
  processes[2]!.crash()
  clock.advance(2_000)
  processes[3]!.crash()
  expect(warnings).toEqual(["A"])
  expect(running.get().enabled).toEqual(["B"])
  expect(processes.map(({ name, stopped }) => [name, stopped])).toEqual([
    ["A", true],
    ["B", false],
    ["A", true],
    ["A", true],
  ])
  running.stop()
  expect(processes[1]!.stopped).toBe(true)
  expect(clock.pending).toBe(0)
})

test("Healthy. A minute of uptime resets the budget without replacing the process", () => {
  const { running, clock, processes } = editor()
  processes[0]!.crash()
  clock.advance(61_000)
  expect(processes).toHaveLength(3)
  processes[2]!.crash()
  clock.advance(1_000)
  expect(processes).toHaveLength(4)
  running.stop()
})

test("Disable. Removing the child cancels its pending restart", () => {
  const { running, clock, processes } = editor()
  processes[0]!.crash()
  running.send({ _tag: "disable", name: "A" })
  clock.advance(1_000)
  expect(processes).toHaveLength(2)
  expect(clock.pending).toBe(0)
  running.stop()
})
