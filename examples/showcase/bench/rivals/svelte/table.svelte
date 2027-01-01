<script>
  let { rows } = $props()
</script>

<table class="orders">
  <tbody>
    {#each rows as o (o.id)}
      <tr class={o.paid ? undefined : "is-open"}>
        <td>{o.id}</td>
        <td>{o.customer}</td>
        <td>{o.show}</td>
        <td>{o.seat}</td>
        <td>{o.cents}</td>
      </tr>
    {/each}
  </tbody>
</table>
