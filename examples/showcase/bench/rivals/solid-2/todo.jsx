import { createMemo, createSignal, createStore, For } from "solid-js"

const FILTERS = { All: () => true, Active: (t) => !t.done, Done: (t) => t.done }

export function Todo() {
  const [items, setItems] = createStore([
    { id: 1, title: "Measure bare WASM counter", done: true },
    { id: 2, title: "Ship keyed reconciler", done: true },
    { id: 3, title: "Port a landing page", done: false },
  ])
  const [draft, setDraft] = createSignal("")
  const [filter, setFilter] = createSignal("All")
  let nextId = 4
  const shown = createMemo(() => items.filter(FILTERS[filter()]))

  const add = (e) => {
    e.preventDefault()
    const title = draft().trim()
    if (!title) return
    setItems((list) => { list.push({ id: nextId++, title, done: false }) })
    setDraft("")
  }
  const toggle = (id) => setItems((list) => {
    const row = list.find((t) => t.id === id)
    row.done = !row.done
  })
  const remove = (id) => setItems((list) => list.filter((t) => t.id !== id))

  return (
    <div class="todo">
      <form class="todo__form" method="post" action="/todos" onSubmit={add}>
        <input type="text" aria-label="New task" name="title" class="todo__input" placeholder="Add a task..." value={draft()} onInput={(e) => setDraft(e.currentTarget.value)} />
        <button type="submit" class="todo__add">Add</button>
      </form>
      <ul class="todo__list">
        <For each={shown()}>
          {(t) => (
            <li class={t.done ? "todo__item is-done" : "todo__item"}>
              <label class="todo__label">
                <input type="checkbox" aria-label={t.title} checked={t.done} onChange={() => toggle(t.id)} />
                <span>{t.title}</span>
              </label>
              <button type="button" class="todo__del" aria-label="Remove task" onClick={() => remove(t.id)}>×</button>
            </li>
          )}
        </For>
      </ul>
      <div class="todo__foot">
        <span class="todo__count">{items.filter((t) => !t.done).length} left</span>
        <div class="todo__filters">
          <For each={Object.keys(FILTERS)}>
            {(f) => <button type="button" class={f === filter() ? "todo__filter is-active" : "todo__filter"} onClick={() => setFilter(f)}>{f}</button>}
          </For>
        </div>
      </div>
    </div>
  )
}