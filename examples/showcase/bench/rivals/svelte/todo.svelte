<script>
  const FILTERS = { All: () => true, Active: (t) => !t.done, Done: (t) => t.done }
  let items = $state([
    { id: 1, title: "Measure bare WASM counter", done: true },
    { id: 2, title: "Ship keyed reconciler", done: true },
    { id: 3, title: "Port a landing page", done: false },
  ])
  let draft = $state("")
  let filter = $state("All")
  let nextId = 4
  let left = $derived(items.filter((t) => !t.done).length)

  function add(e) {
    e.preventDefault()
    const title = draft.trim()
    if (!title) return
    items.push({ id: nextId++, title, done: false })
    draft = ""
  }
</script>

<div class="todo">
  <form class="todo__form" method="post" action="/todos" onsubmit={add}>
    <input type="text" aria-label="New task" name="title" class="todo__input" placeholder="Add a task..." bind:value={draft} />
    <button type="submit" class="todo__add">Add</button>
  </form>
  <ul class="todo__list">
    {#each items.filter(FILTERS[filter]) as t (t.id)}
      <li class={t.done ? "todo__item is-done" : "todo__item"}>
        <label class="todo__label">
          <input type="checkbox" aria-label={t.title} checked={t.done} onchange={() => (t.done = !t.done)} />
          <span>{t.title}</span>
        </label>
        <button type="button" class="todo__del" aria-label="Remove task" onclick={() => (items = items.filter((x) => x.id !== t.id))}>×</button>
      </li>
    {/each}
  </ul>
  <div class="todo__foot">
    <span class="todo__count">{left} left</span>
    <div class="todo__filters">
      {#each Object.keys(FILTERS) as f (f)}
        <button type="button" class={f === filter ? "todo__filter is-active" : "todo__filter"} onclick={() => (filter = f)}>{f}</button>
      {/each}
    </div>
  </div>
</div>