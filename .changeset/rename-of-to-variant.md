---
"@understudy-build/mini-fsm": minor
---

The type helper that narrows a tagged union to the variants with a given tag is now `Variant`: `Variant<State, "loading">` reads as the `loading` variant of `State`.

Breaking change: `Of` is renamed `Variant`. Replace `Of<U, K>` with `Variant<U, K>`; the type is unchanged.
