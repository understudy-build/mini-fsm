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

export type PersistedSlot<S> = Slot<S, Tagged> & {
  /** Explicitly removes the stored key, even after a conflict or incompatible snapshot. */
  readonly clear: () => void
}

type Decoder<S> = StandardSchemaV1<unknown, S>
type Format<S> = {
  readonly schema: Decoder<S>
  readonly version: number
  /** Each synchronous schema decodes one older version directly into the current state. */
  readonly migrate?: Readonly<Record<number, Decoder<NoInfer<S>>>>
}

/**
 * The current schema decodes saved JSON and selects which states and fields to save.
 * A state outside it removes the checkpoint. Its output must round-trip through JSON.
 * Pass a schema alone to use the persister's version. For upgrades, pass
 * `{ schema, version, migrate: { 1: oldSchema.transform(toCurrent) } }`.
 * The current schema checks the migration result. The next commit writes the new version.
 */
export type Persist = <S extends Tagged>(
  key: string,
  format: Decoder<S> | Format<S>,
) => PersistedSlot<S>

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
  <S extends Tagged>(key: string, format: Decoder<S> | Format<S>): PersistedSlot<S> => {
    const { schema, version, migrate }: Format<S> =
      "~standard" in format ? { schema: format, version: defaultVersion } : format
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
    const clear = () => {
      previous = null
      try {
        resolve(target)?.removeItem(key)
      } catch {
        // Storage may be unavailable or denied.
      }
    }
    const read = (storage: Storage) => {
      try {
        return storage.getItem(key)
      } catch (error) {
        onDiscard(key, { _tag: "load", error })
      }
    }
    const unchanged = (storage: Storage) => {
      const current = read(storage)
      if (current === undefined) return false
      if (current === previous) return true
      onDiscard(key, { _tag: "conflict" })
      return false
    }
    const validate = (value: unknown, decoder: Decoder<S>) => {
      const result = decoder["~standard"].validate(value)
      if ("then" in result) {
        // A rejecting async schema must not leave a second, unhandled error.
        void result.catch(() => {})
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
      let result: StandardSchemaV1.Result<S>
      try {
        result = validate(state, migrate[from]!)
        if (!result.issues) result = validate(result.value, schema)
      } catch (error) {
        return incompatible({ _tag: "migration", from, error })
      }
      if (result.issues) return incompatible({ _tag: "migration", from, issues: result.issues })
      return result.value
    }

    return {
      load: () => {
        previous = null
        const storage = resolve(target)
        if (!storage) return
        const text = read(storage)
        if (text == null) return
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
        const result = validate(state, schema)
        previous = text
        if (!result.issues) return result.value
        onDiscard(key, { _tag: "invalid", issues: result.issues })
      },
      save: (state) => {
        const storage = resolve(target)
        if (!storage) return
        const result = validate(state, schema)
        let text: string | null
        try {
          text = result.issues ? null : JSON.stringify({ version, state: result.value })
        } catch (error) {
          if (unchanged(storage)) clear()
          onDiscard(key, { _tag: "save", error })
          return
        }
        if (!unchanged(storage) || text === previous) return
        try {
          if (text === null) storage.removeItem(key)
          else storage.setItem(key, text)
          previous = text
        } catch (error) {
          if (text !== null && unchanged(storage)) clear()
          onDiscard(key, { _tag: "save", error })
        }
      },
      clear,
    }
  }
