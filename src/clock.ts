import type { Clock } from "./types.ts"

// Above this magnitude adding one millisecond can leave a clock unchanged.
export const isTime = (value: number): boolean =>
  Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER

export const systemClock: Clock = {
  now: () => Date.now(),
  schedule: (ms, fire) => {
    const handle = setTimeout(fire, ms)
    return () => clearTimeout(handle)
  },
}

// Keep the cancellation gate even for clocks that already queued the callback.
export const schedule = (
  clock: Clock,
  { ms, fire }: { ms: number; fire: () => void },
): (() => void) => {
  let stopped = false
  let cancel: () => void
  const arm = (remaining: number) => {
    const chunk = Math.min(remaining, 2_147_483_647)
    cancel = clock.schedule(chunk, () => {
      if (stopped) return
      if (remaining > chunk) arm(remaining - chunk)
      else fire()
    })
  }
  arm(ms)
  return () => {
    stopped = true
    cancel()
  }
}

export type ManualClock = Clock & {
  readonly pending: number
  /** Run due callbacks in deadline then registration order. Promise continuations stay asynchronous. */
  readonly advance: (ms: number) => void
}

type Timer = { readonly at: number; readonly order: number; readonly fire: () => void }

// Later timers come first so firing a batch only pops from the end.
export const manualClock = (initial = 0): ManualClock => {
  if (!isTime(initial)) throw new RangeError("Initial time out of range")
  const timers: Array<Timer> = []
  let time = initial
  let order = 0
  let advancing = false
  const deadline = (ms: number) => {
    if (ms < 0 || !isTime(ms) || !isTime(time + ms)) throw new RangeError(`Invalid delay: ${ms}`)
    return time + ms
  }
  const position = (timer: Timer) => {
    let low = 0
    let high = timers.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      const other = timers[mid]!
      if (other.at > timer.at || (other.at === timer.at && other.order > timer.order)) low = mid + 1
      else high = mid
    }
    return low
  }
  return {
    now: () => time,
    get pending() {
      return timers.length
    },
    schedule: (ms, fire) => {
      const timer = { at: deadline(ms), order: order++, fire }
      timers.splice(position(timer), 0, timer)
      return () => {
        const index = position(timer)
        if (timers[index] === timer) timers.splice(index, 1)
      }
    },
    advance: (ms) => {
      if (advancing) throw new Error("Cannot advance a clock inside its own callback")
      const target = deadline(ms)
      advancing = true
      try {
        let turns = 0
        while (timers.length && timers.at(-1)!.at <= target) {
          const next = timers.at(-1)!
          if (time !== next.at) turns = 0
          if (++turns > 10_000) throw new RangeError(`Over 10,000 timers at ${time} ms`)
          timers.pop()
          time = next.at
          next.fire()
        }
        time = target
      } finally {
        advancing = false
      }
    },
  }
}
