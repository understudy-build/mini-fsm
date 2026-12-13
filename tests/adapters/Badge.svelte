<script lang="ts">
  import { createActor } from '../../src/adapters/svelte.ts'
  import type { Actor } from '../../src/index.ts'
  import type { Cart, CartEvent, CartOutput } from '../shop.ts'

  const { target, onTrack }: { target: Actor<Cart, CartEvent, CartOutput>; onTrack: (tag: string) => void } = $props()
  const badge = createActor(target, (s) => s._tag)

  $effect(() => {
    onTrack(badge.state)
  })
</script>

<p>{badge.state}</p>
