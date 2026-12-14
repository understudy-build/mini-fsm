import type { Cleanup } from "./types.ts"

export type Teardown = { controllers: AbortController[]; cleanups: Cleanup[] }

type Handle<I> = {
  identity: I
  readonly controller: AbortController
  cleanup?: Cleanup
}

// Keep handles, never past start closures that would pin old snapshots.
export const registry = <Key, I>(): {
  live: Map<Key, Handle<I>>
  open: (key: Key, identity: I) => Handle<I>
  detach: (key: Key, batch: Teardown) => void
  stop: (batch: Teardown) => void
} => {
  const live = new Map<Key, Handle<I>>()
  const open = (key: Key, identity: I): Handle<I> => {
    const handle = { controller: new AbortController(), identity }
    live.set(key, handle)
    return handle
  }
  const detach = (key: Key, batch: Teardown) => {
    const handle = live.get(key)!
    live.delete(key)
    batch.controllers.push(handle.controller)
    if (handle.cleanup) batch.cleanups.push(handle.cleanup)
  }
  const stop = (batch: Teardown) => {
    for (const key of live.keys()) detach(key, batch)
  }
  return { live, open, detach, stop }
}
