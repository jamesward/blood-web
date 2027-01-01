<script>
  import { orders } from "../model.js"
  import OrderTable from "./table.svelte"

  let rows = $state.raw([])
  const update = () => (rows = rows.map((o, i) => (i % 10 === 0 ? { ...o, customer: o.customer + " !" } : o)))
  const mark = () => (rows = rows.map((o, i) => (i === 500 ? { ...o, paid: !o.paid } : o)))
  function swap() {
    const next = rows.slice()
    ;[next[1], next[998]] = [next[998], next[1]]
    rows = next
  }
</script>

<div class="bench">
  <div class="bench__bar">
    <button type="button" data-op="create" onclick={() => (rows = orders(1000))}>Create</button>
    <button type="button" data-op="update" onclick={update}>Update</button>
    <button type="button" data-op="mark" onclick={mark}>Mark</button>
    <button type="button" data-op="swap" onclick={swap}>Swap</button>
    <button type="button" data-op="clear" onclick={() => (rows = [])}>Clear</button>
  </div>
  <OrderTable {rows} />
</div>
