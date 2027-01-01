<script setup>
import { computed, ref } from "vue"

const FILTERS = { All: () => true, Active: (t) => !t.done, Done: (t) => t.done }
const items = ref([
  { id: 1, title: "Measure bare WASM counter", done: true },
  { id: 2, title: "Ship keyed reconciler", done: true },
  { id: 3, title: "Port a landing page", done: false },
])
const draft = ref("")
const filter = ref("All")
let nextId = 4
const shown = computed(() => items.value.filter(FILTERS[filter.value]))
const left = computed(() => items.value.filter((t) => !t.done).length)

function add() {
  const title = draft.value.trim()
  if (!title) return
  items.value.push({ id: nextId++, title, done: false })
  draft.value = ""
}
function remove(id) {
  items.value = items.value.filter((t) => t.id !== id)
}
</script>

<template>
  <div class="todo">
    <form class="todo__form" method="post" action="/todos" @submit.prevent="add">
      <input v-model="draft" type="text" aria-label="New task" name="title" class="todo__input" placeholder="Add a task..." />
      <button type="submit" class="todo__add">Add</button>
    </form>
    <ul class="todo__list">
      <li v-for="t in shown" :key="t.id" :class="t.done ? 'todo__item is-done' : 'todo__item'">
        <label class="todo__label">
          <input type="checkbox" :aria-label="t.title" :checked="t.done" @change="t.done = !t.done" />
          <span>{{ t.title }}</span>
        </label>
        <button type="button" class="todo__del" aria-label="Remove task" @click="remove(t.id)">×</button>
      </li>
    </ul>
    <div class="todo__foot">
      <span class="todo__count">{{ left }} left</span>
      <div class="todo__filters">
        <button v-for="(_, f) in FILTERS" :key="f" type="button" :class="f === filter ? 'todo__filter is-active' : 'todo__filter'" @click="filter = f">{{ f }}</button>
      </div>
    </div>
  </div>
</template>