<script setup>
defineProps({ rows: { type: Array, required: true } })
</script>

<template>
  <table class="orders">
    <tbody>
      <tr v-for="o in rows" :key="o.id" v-memo="[o]" :class="o.paid ? undefined : 'is-open'">
        <td>{{ o.id }}</td>
        <td>{{ o.customer }}</td>
        <td>{{ o.show }}</td>
        <td>{{ o.seat }}</td>
        <td>{{ o.cents }}</td>
      </tr>
    </tbody>
  </table>
</template>
