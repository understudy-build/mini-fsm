import type { Slot, Tagged } from "./index.ts"
import type { StandardSchemaV1 } from "./standard-schema.ts"

export type { StandardSchemaV1 }

/** The part of the Web Storage API a persister uses. `localStorage` and `sessionStorage` fit. */
export type Storage = {
  readonly getItem: (key: string) => string | null
  readonly setItem: (key: string, value: string) => void
  readonly removeItem: (key: string) => void
}

/** `"local"` or `"session"` resolves browser Web Storage safely (undefined on SSR or restricted iframes). */
export type StorageTarget = "local" | "session" | Storage | undefined

type Issues = ReadonlyArray<StandardSchemaV1.Issue>
type Incompatibility =
  | { readonly _tag: "version"; readonly found: unknown }
  | { readonly _tag: "migration"; readonly from: number; readonly issues: Issues }
  | { readonly _tag: "migration"; readonly from: number; readonly error: unknown }

/** A version mismatch must stop the actor before initial work can repeat a saved operation. */
export class IncompatibleSnapshot extends Error {
  readonly _tag = "IncompatibleSnapshot"
  override readonly name = "IncompatibleSnapshot"
  readonly key: string
  readonly version: number
  readonly reason: Incompatibility

  constructor(key: string, { version, reason }: { version: number; reason: Incompatibility }) {
    const found = reason._tag === "version" ? reason.found : reason.from
    const saved = isVersion(found) ? `version ${found}` : "a missing or invalid version"
    super(`"${key}": cannot restore ${saved} as version ${version}`, {
      cause: "error" in reason ? reason.error : reason,
    })
    this.key = key
    this.version = version
    this.reason = reason
  }
}

/**
 * Loading falls back to the initial state for `load`, `json` and `invalid`. A `version` or
 * `migration` failure throws IncompatibleSnapshot. A `conflict` skips a stale write, while
 * `save` reports a failed write or automatic removal. Neither rolls back the actor.
 */
export type Discard =
  | Incompatibility
  | { readonly _tag: "load"; readonly error: unknown }
  | { readonly _tag: "json"; readonly error: unknown }
  | { readonly _tag: "invalid"; readonly issues: Issues }
  | { readonly _tag: "save"; readonly error: unknown }
  | { readonly _tag: "conflict" }

/** Leave the previous checkpoint untouched. */
export const skip: unique symbol = Symbol("mini-fsm.persist.skip")
/** Remove the current checkpoint, subject to the same conflict check as a write. */
export const clear: unique symbol = Symbol("mini-fsm.persist.clear")

export type PersistedSlot<S, Raw = Tagged> = Slot<S, Raw> & {
  /** Explicitly removes the stored key, even after a conflict or incompatible snapshot. */
  readonly clear: () => void
}

type Decoder<S> = StandardSchemaV1<unknown, S>
type Validation<S> = ReturnType<Decoder<S>["~standard"]["validate"]>
type Format<S, Raw> = {
  readonly schema: Decoder<S>
  readonly version?: number
  /** Project a machine state to a checkpoint. Only explicit clear removes it in this mode. */
  readonly encode?: (state: Raw) => NoInfer<S> | typeof skip | typeof clear
  /** Each synchronous schema decodes one older version directly into the current state. */
  readonly migrate?: Readonly<Record<number, Decoder<NoInfer<S>>>>
}

/**
 * The current schema decodes saved JSON and selects which states and fields to save.
 * Without encode, states outside the schema remove the checkpoint. With encode, invalid
 * projections report issues and preserve the previous checkpoint.
 * Pass a schema alone to use the persister's version. For upgrades, pass
 * `{ schema, version, migrate: { 1: oldSchema.transform(toCurrent) } }`.
 * The current schema checks the migration result. The next commit writes the new version.
 */
export type Persist = <const S extends Tagged, Raw extends Tagged = Tagged>(
  key: string,
  format: Decoder<S> | Format<S, Raw>,
) => PersistedSlot<S, Raw>

const resolve = (target: StorageTarget): Storage | undefined => {
  if (target !== "local" && target !== "session") return target
  if (typeof window === "undefined") return undefined
  try {
    return target === "local" ? window.localStorage : window.sessionStorage
  } catch {
    return undefined
  }
}

const isVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

/**
 * Stores `{ version, state }` as JSON. Use a separate slot per writer. Before each automatic
 * mutation, compare the bytes last loaded or saved with the current value. This detects a
 * competing save or deletion already visible to this writer. A concurrent write can still
 * land between the check and the write. Use a transaction for strict coordination.
 */
export const createPersister =
  (
    target: StorageTarget,
    {
      version: defaultVersion = 0,
      onDiscard = () => {},
    }: {
      /** Default version for slots created by this persister. Defaults to `0`. */
      readonly version?: number
      readonly onDiscard?: (key: string, reason: Discard) => void
    } = {},
  ): Persist =>
  <const S extends Tagged, Raw extends Tagged = Tagged>(
    key: string,
    format: Decoder<S> | Format<S, Raw>,
  ): PersistedSlot<S, Raw> => {
    const {
      schema,
      version = defaultVersion,
      migrate,
      encode,
    }: Format<S, Raw> = "~standard" in format ? { schema: format } : format
    if (!isVersion(version)) {
      throw new RangeError(`"${key}": version must be a nonnegative safe integer`)
    }
    for (const source of Object.keys(migrate ?? {})) {
      const from = Number(source)
      if (!isVersion(from) || from >= version || source !== String(from)) {
        throw new RangeError(
          `"${key}": expected a migration from an older version, got "${source}"`,
        )
      }
    }

    let previous: string | null = null
    const remove = (storage: Storage) => {
      storage.removeItem(key)
      previous = null
    }
    const synchronous = (result: Validation<S>) => {
      if ("then" in result) {
        // A rejecting async schema must not leave a second, unhandled error.
        void result.then(undefined, () => {})
        throw new Error(`"${key}": only synchronous schemas are supported`)
      }
      return result
    }
    const incompatible = (reason: Incompatibility): never => {
      onDiscard(key, reason)
      throw new IncompatibleSnapshot(key, { version, reason })
    }
    const upgrade = (state: unknown, from: unknown): S => {
      if (!isVersion(from) || from >= version || !migrate || !Object.hasOwn(migrate, from)) {
        return incompatible({ _tag: "version", found: from })
      }
      const decode = (value: unknown, decoder: Decoder<S>): S => {
        let pending: Validation<S>
        try {
          pending = decoder["~standard"].validate(value)
        } catch (error) {
          return incompatible({ _tag: "migration", from, error })
        }
        const result = synchronous(pending)
        if (result.issues) return incompatible({ _tag: "migration", from, issues: result.issues })
        return result.value
      }
      return decode(decode(state, migrate[from]!), schema)
    }

    // Rollback is best effort. A failed comparison or cleanup must never mask
    // the original write failure or delete a concurrent writer's checkpoint.
    const rollback = (storage: Storage, error: unknown) => {
      try {
        if (storage.getItem(key) === previous) remove(storage)
      } catch {
        // Keep the last known bytes if the rollback itself failed.
      }
      onDiscard(key, { _tag: "save", error })
    }

    return {
      load: () => {
        previous = null
        const storage = resolve(target)
        if (!storage) return
        let text: string | null
        try {
          text = storage.getItem(key)
        } catch (error) {
          onDiscard(key, { _tag: "load", error })
          return
        }
        if (text === null) return
        let saved: unknown
        try {
          saved = JSON.parse(text)
        } catch (error) {
          previous = text
          onDiscard(key, { _tag: "json", error })
          return
        }
        const record = typeof saved === "object" && saved !== null ? saved : {}
        const found =
          "version" in record && Object.hasOwn(record, "version") ? record.version : undefined
        const state = "state" in record && Object.hasOwn(record, "state") ? record.state : undefined
        if (found !== version) {
          const value = upgrade(state, found)
          previous = text
          return value
        }
        const result = synchronous(schema["~standard"].validate(state))
        previous = text
        if (!result.issues) return result.value
        onDiscard(key, { _tag: "invalid", issues: result.issues })
      },
      save: (state) => {
        const storage = resolve(target)
        if (!storage) return
        let pending: Validation<S> | typeof clear
        try {
          const projected = encode ? encode(state) : state
          if (projected === skip) return
          pending = projected === clear ? clear : schema["~standard"].validate(projected)
        } catch (error) {
          onDiscard(key, { _tag: "save", error })
          return
        }
        let text: string | null = null
        if (pending !== clear) {
          const result = synchronous(pending)
          if (result.issues) {
            if (encode) {
              onDiscard(key, { _tag: "invalid", issues: result.issues })
              return
            }
          } else {
            try {
              text = JSON.stringify({ version, state: result.value })
            } catch (error) {
              rollback(storage, error)
              return
            }
          }
        }
        let current: string | null
        try {
          current = storage.getItem(key)
        } catch (error) {
          onDiscard(key, { _tag: "save", error })
          return
        }
        if (current !== previous) {
          onDiscard(key, { _tag: "conflict" })
          return
        }
        if (text === previous) return
        try {
          if (text === null) remove(storage)
          else {
            storage.setItem(key, text)
            previous = text
          }
        } catch (error) {
          if (text !== null) rollback(storage, error)
          else onDiscard(key, { _tag: "save", error })
        }
      },
      clear: () => {
        const storage = resolve(target)
        if (!storage) return
        try {
          remove(storage)
        } catch {
          // Explicit clear is best effort and leaves the last comparison intact.
        }
      },
    }
  }
