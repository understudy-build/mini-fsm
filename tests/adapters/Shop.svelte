<script lang="ts">
  import { createMachine } from '../../src/adapters/svelte.ts'
  import { cartMachine } from '../shop.ts'

  const cart = createMachine(cartMachine, { onOutput: () => {} })
</script>

<button type="button" onclick={() => cart.send({ _tag: 'add' })}>Add</button>
<button type="button" disabled={!cart.can({ _tag: 'pay' })} onclick={() => cart.send({ _tag: 'pay' })}>
  Pay
</button>
