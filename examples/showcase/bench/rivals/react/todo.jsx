import { useState } from "react"

const SEED = [
  { id: 1, title: "Measure bare WASM counter", done: true },
  { id: 2, title: "Ship keyed reconciler", done: true },
  { id: 3, title: "Port a landing page", done: false },
]
const FILTERS = { All: () => true, Active: (t) => !t.done, Done: (t) => t.done }

export function Todo() {
  const [items, setItems] = useState(SEED)
  const [draft, setDraft] = useState("")
  const [filter, setFilter] = useState("All")
  const [nextId, setNextId] = useState(4)

  const add = (e) => {
    e.preventDefault()
    const title = draft.trim()
    if (!title) return
    setItems((list) => [...list, { id: nextId, title, done: false }])
    setNextId((n) => n + 1)
    setDraft("")
  }
  const toggle = (id) => setItems((list) => list.map((t) => (t.id === id ? { ...t, done: !t.done } : t)))
  const remove = (id) => setItems((list) => list.filter((t) => t.id !== id))

  return (
    <div className="todo">
      <form className="todo__form" method="post" action="/todos" onSubmit={add}>
        <input type="text" aria-label="New task" name="title" className="todo__input" placeholder="Add a task..." value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className="todo__add">Add</button>
      </form>
      <ul className="todo__list">
        {items.filter(FILTERS[filter]).map((t) => (
          <li key={t.id} className={t.done ? "todo__item is-done" : "todo__item"}>
            <label className="todo__label">
              <input type="checkbox" aria-label={t.title} checked={t.done} onChange={() => toggle(t.id)} />
              <span>{t.title}</span>
            </label>
            <button type="button" className="todo__del" aria-label="Remove task" onClick={() => remove(t.id)}>×</button>
          </li>
        ))}
      </ul>
      <div className="todo__foot">
        <span className="todo__count">{items.filter((t) => !t.done).length} left</span>
        <div className="todo__filters">
          {Object.keys(FILTERS).map((f) => (
            <button type="button" key={f} className={f === filter ? "todo__filter is-active" : "todo__filter"} onClick={() => setFilter(f)}>{f}</button>
          ))}
        </div>
      </div>
    </div>
  )
}