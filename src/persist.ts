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

/**
 * Why data was discarded or failed to persist. `load`, `json`, `version`, and `invalid`: saved
 * data did not load, so the actor falls back to `initial`. `save`: a write failed (such as over
 * quota), so the key is removed and the next visit starts fresh instead of resuming an older state.
 */
export type Discard =
  | { readonly _tag: "load"; readonly error: unknown }
  | { readonly _tag: "json"; readonly error: unknown }
  | { readonly _tag: "version"; readonly found: unknown }
  | { readonly _tag: "invalid"; readonly issues: ReadonlyArray<StandardSchemaV1.Issue> }
  | { readonly _tag: "save"; readonly error: unknown }

export type PersistedSlot<S> = Slot<S, Tagged> & {
  /** Removes the stored key without triggering `onDiscard`. */
  readonly clear: () => void
}

/**
 * `schema` is the persistence boundary: states it accepts are saved and restored, and moving to a
 * state outside `schema` (such as a final state) removes the key so the next visit starts fresh
 * without firing `onDiscard`. The schema decodes what `JSON.stringify` wrote, so its encoded form
 * must be the state itself.
 */
export type Persist = <S extends Tagged>(
  key: string,
  schema: StandardSchemaV1<unknown, S>,
  options?: {
    /** Overrides the persister's default version for this key. */
    readonly version?: number
  },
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

/**
 * Stores `{ version, state }` as JSON under each key, and validates `state` with the key's schema
 * on load and save. Pass `"local"` or `"session"` for SSR-safe browser storage, a custom `Storage`,
 * or `undefined` to disable persistence.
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
  (key, schema, options) => {
    const version = options?.version ?? defaultVersion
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
        let saved: { readonly version?: unknown; readonly state?: unknown } | null
        try {
          saved = JSON.parse(text)
        } catch (error) {
          onDiscard(key, { _tag: "json", error })
          return
        }
        const found = saved?.version
        if (found !== version) {
          onDiscard(key, { _tag: "version", found })
          return
        }
        const result = validate(saved?.state, schema)
        if (!result.issues) return result.value
        onDiscard(key, { _tag: "invalid", issues: result.issues })
      },
      // A failed write never comes out of `send`: the step goes on, and the view keeps up.
      save: (state) => {
        const result = validate(state, schema)
        if (result.issues) {
          remove()
          return
        }
        const storage = resolve(target)
        try {
          storage?.setItem(key, JSON.stringify({ version, state }))
        } catch (error) {
          remove()
          onDiscard(key, { _tag: "save", error })
        }
      },
      clear: remove,
    }
  }
