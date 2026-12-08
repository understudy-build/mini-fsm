export type Tagged = { readonly _tag: string }

/** Narrows a tagged union `U` to the variant(s) whose `_tag` matches `K`. */
export type Variant<U extends Tagged, K extends U["_tag"]> = Extract<U, { readonly _tag: K }>

/** Narrows `state` to the listed tag variant(s). Requires at least one tag. */
export const matches = <S extends Tagged, const K extends S["_tag"]>(
  state: S,
  ...tags: readonly [K, ...ReadonlyArray<K>]
): state is Variant<S, K> => tags.some((tag) => tag === state._tag)

type MatchResult<U extends Tagged, Handlers> = Handlers[U["_tag"] & keyof Handlers] extends (
  ...args: ReadonlyArray<never>
) => infer R
  ? R
  : never

/** Exhaustively branches on a `Tagged` union by `_tag`, returning the union of all arm results. */
export const match = <
  U extends Tagged,
  Handlers extends { readonly [K in U["_tag"]]: (variant: Variant<U, K>) => unknown },
>(
  value: U,
  handlers: Handlers & { readonly [K in Exclude<keyof Handlers, U["_tag"]>]: never },
): MatchResult<U, Handlers> => {
  // Indexed by `value._tag`, guaranteed to match a key in the exhaustive handler map.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const map = handlers as unknown as Readonly<
    Record<string, ((variant: U) => MatchResult<U, Handlers>) | undefined>
  >
  if (!Object.hasOwn(map, value._tag)) {
    throw new Error(`Unhandled tag "${value._tag}"`)
  }
  return map[value._tag]!(value)
}
