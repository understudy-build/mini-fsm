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

/** Return from `encode` to keep the last persisted checkpoint untouched (transient in-flight states). */
export const skip: unique symbol = Symbol("mini-fsm.persist.skip")

/** Return from `encode` to remove the persisted key without calling `onDiscard` (terminal states). */
export const clear: unique symbol = Symbol("mini-fsm.persist.clear")

/**
 * Why data was discarded or failed to persist.
 * - `load`, `json`, `version`, `expired`, `invalid`: saved data did not load, so the actor falls back to `initial`.
 * - `save`: a write failed (such as over quota); behavior depends on `onSaveError` (`"remove"` by default, or `"keep"`).
 */
export type Discard =
  | { readonly _tag: "load"; readonly error: unknown }
  | { readonly _tag: "json"; readonly error: unknown }
  | { readonly _tag: "version"; readonly found: unknown }
  | { readonly _tag: "expired"; readonly savedAt: unknown }
  | { readonly _tag: "invalid"; readonly issues: ReadonlyArray<StandardSchemaV1.Issue> }
  | { readonly _tag: "save"; readonly error: unknown }

export type PersistedSlot<S, Saved = Tagged> = Slot<S, Saved> & {
  /** Removes the stored key without triggering `onDiscard`. */
  readonly clear: () => void
}

export type PersistOptions<Raw extends Tagged = Tagged> = {
  /** Overrides the persister's default version for this key. */
  readonly version?: number
  /**
   * Migrates saved data from another version before validating against `schema`.
   * Return `undefined` to discard (reporting `{ _tag: "version", found }` to `onDiscard`).
   */
  readonly migrate?: (saved: unknown, foundVersion: unknown) => unknown
  /**
   * Projects a live machine state before persisting:
   * - return a value to validate with `schema` and write `result.value`,
   * - return `skip` to leave the existing persisted checkpoint intact (transient states),
   * - return `clear` to delete the stored key without firing `onDiscard` (terminal states).
   */
  readonly encode?: (state: Raw) => unknown
  /**
   * Time-to-live in milliseconds from `savedAt`. Expired entries are removed on load and reported
   * as `{ _tag: "expired", savedAt }` to `onDiscard`.
   */
  readonly ttl?: number
  /** Clock returning epoch ms for `ttl` stamps and checks. Defaults to `Date.now`. */
  readonly now?: () => number
  /**
   * Behavior when `storage.setItem` throws: `"remove"` (default) deletes the key to avoid stale
   * rollbacks; `"keep"` preserves the last durable checkpoint on transient storage failures.
   */
  readonly onSaveError?: "remove" | "keep"
  /**
   * When `true`, removes corrupt JSON or schema-invalid data on load. Never deletes records on
   * version mismatch so rolling deploys stay safe. Defaults to `false`.
   */
  readonly removeCorrupt?: boolean
}

/**
 * `schema` is the persistence boundary: states it accepts are saved (`result.value`) and restored,
 * and moving to a state outside `schema` removes the key (unless `encode` returns `skip` to keep
 * the prior checkpoint across transient states).
 */
export type Persist = <S extends Tagged, Raw extends Tagged = Tagged>(
  key: string,
  schema: StandardSchemaV1<unknown, S>,
  options?: PersistOptions<Raw>,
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

/**
 * Stores `{ version, state }` (plus `savedAt` when `ttl` is set) as JSON under each key, and
 * validates `state` with the key's schema on load and save. Pass `"local"` or `"session"` for
 * SSR-safe browser storage, a custom `Storage`, or `undefined` to disable persistence.
 */
export const createPersister =
  (
    target: StorageTarget,
    {
      version: defaultVersion = 0,
      onDiscard = () => {},
      onSaveError: defaultOnSaveError = "remove",
      removeCorrupt: defaultRemoveCorrupt = false,
      now: defaultNow = () => Date.now(),
    }: {
      /** Default version for slots created by this persister. Defaults to `0`. */
      readonly version?: number
      readonly onDiscard?: (key: string, reason: Discard) => void
      /** Default save-error policy for slots created by this persister. Defaults to `"remove"`. */
      readonly onSaveError?: "remove" | "keep"
      /** Default corrupt-entry cleanup policy on load. Defaults to `false`. */
      readonly removeCorrupt?: boolean
      /** Default clock returning epoch ms for `ttl`. Defaults to `Date.now`. */
      readonly now?: () => number
    } = {},
  ): Persist =>
  <S extends Tagged, Raw extends Tagged = Tagged>(
    key: string,
    schema: StandardSchemaV1<unknown, S>,
    options?: PersistOptions<Raw>,
  ): PersistedSlot<S, Raw> => {
    const version = options?.version ?? defaultVersion
    const migrate = options?.migrate
    const encode = options?.encode
    const ttl = options?.ttl
    const now = options?.now ?? defaultNow
    const onSaveError = options?.onSaveError ?? defaultOnSaveError
    const removeCorrupt = options?.removeCorrupt ?? defaultRemoveCorrupt

    const remove = () => {
      try {
        resolve(target)?.removeItem(key)
      } catch {
        // Storage may be unavailable or denied; never crash `send` or `clear`.
      }
    }
    const validate = <T>(value: unknown, validateSchema: StandardSchemaV1<unknown, T>) => {
      const result = validateSchema["~standard"].validate(value)
      if ("then" in result) throw new Error(`"${key}": only synchronous schemas are supported`)
      return result
    }

    return {
      load: () => {
        const storage = resolve(target)
        let text: string | null | undefined
        try {
          text = storage?.getItem(key)
        } catch (error) {
          onDiscard(key, { _tag: "load", error })
          return
        }
        if (text == null) return
        // Any JSON: reading a property of a number or a string gives undefined too.
        let saved: {
          readonly version?: unknown
          readonly state?: unknown
          readonly savedAt?: unknown
        } | null
        try {
          saved = JSON.parse(text)
        } catch (error) {
          if (removeCorrupt) remove()
          onDiscard(key, { _tag: "json", error })
          return
        }
        if (ttl !== undefined) {
          const savedAt = saved?.savedAt
          if (typeof savedAt !== "number" || !Number.isFinite(savedAt) || now() - savedAt > ttl) {
            remove()
            onDiscard(key, { _tag: "expired", savedAt })
            return
          }
        }
        const found = saved?.version
        let candidate: unknown = saved?.state
        if (found !== version) {
          if (!migrate) {
            onDiscard(key, { _tag: "version", found })
            return
          }
          const migrated = migrate(candidate, found)
          if (migrated === undefined) {
            onDiscard(key, { _tag: "version", found })
            return
          }
          candidate = migrated
        }
        const result = validate(candidate, schema)
        if (!result.issues) return result.value
        if (removeCorrupt) remove()
        onDiscard(key, { _tag: "invalid", issues: result.issues })
      },
      // A failed write never comes out of `send`: the step goes on, and the view keeps up.
      save: (state: Raw) => {
        const projected = encode ? encode(state) : state
        if (projected === skip) return
        if (projected === clear) {
          remove()
          return
        }
        const result = validate(projected, schema)
        if (result.issues) {
          remove()
          return
        }
        const storage = resolve(target)
        const envelope =
          ttl !== undefined
            ? { version, state: result.value, savedAt: now() }
            : { version, state: result.value }
        try {
          storage?.setItem(key, JSON.stringify(envelope))
        } catch (error) {
          if (onSaveError === "remove") remove()
          onDiscard(key, { _tag: "save", error })
        }
      },
      clear: remove,
    }
  }
