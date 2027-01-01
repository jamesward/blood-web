<script setup>
import { ref } from "vue"
const props = defineProps({ start: { type: Number, default: 0 }, label: { type: String, default: "" } })
const count = ref(props.start)
</script>

<template>
  <div class="counter">
    <span v-if="label" class="counter__label">{{ label }}</span>
    <button type="button" class="counter__btn" aria-label="Decrement" @click="count--">-</button>
    <span class="counter__val">{{ count }}</span>
    <button type="button" class="counter__btn" aria-label="Increment" @click="count++">+</button>
  </div>
</template>