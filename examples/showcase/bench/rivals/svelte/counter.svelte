<script>
  let { start = 0, label = "" } = $props()
  // svelte-ignore state_referenced_locally
  let count = $state(start)
</script>

<div class="counter">
  {#if label}<span class="counter__label">{label}</span>{/if}
  <button type="button" class="counter__btn" aria-label="Decrement" onclick={() => count--}>-</button>
  <span class="counter__val">{count}</span>
  <button type="button" class="counter__btn" aria-label="Increment" onclick={() => count++}>+</button>
</div>