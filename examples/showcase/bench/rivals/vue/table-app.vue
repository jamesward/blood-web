<script setup>
import { shallowRef } from "vue"
import { orders } from "../model.js"
import OrderTable from "./table.vue"

const rows = shallowRef([])
const update = () => (rows.value = rows.value.map((o, i) => (i % 10 === 0 ? { ...o, customer: o.customer + " !" } : o)))
const mark = () => (rows.value = rows.value.map((o, i) => (i === 500 ? { ...o, paid: !o.paid } : o)))
function swap() {
  const next = rows.value.slice()
  ;[next[1], next[998]] = [next[998], next[1]]
  rows.value = next
}
</script>

<template>
  <div class="bench">
    <div class="bench__bar">
      <button type="button" data-op="create" @click="rows = orders(1000)">Create</button>
      <button type="button" data-op="update" @click="update">Update</button>
      <button type="button" data-op="mark" @click="mark">Mark</button>
      <button type="button" data-op="swap" @click="swap">Swap</button>
      <button type="button" data-op="clear" @click="rows = []">Clear</button>
    </div>
    <OrderTable :rows="rows" />
  </div>
</template>
