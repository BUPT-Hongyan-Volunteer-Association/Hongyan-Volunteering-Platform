<script setup lang="ts">
import { onMounted, ref } from 'vue';

defineProps<{ result: string; loading: boolean; error: string }>();
defineEmits<{ next: [] }>();
const receipt = ref<HTMLElement>();
onMounted(() => receipt.value?.focus());
</script>

<template>
  <div class="notice" tabindex="-1" ref="receipt">
    <div class="page-actions">
      <strong role="status">{{ result }}</strong>
      <slot />
      <button class="primary" :disabled="loading" @click="$emit('next')">查看下一条待办</button>
    </div>
    <p v-if="error" role="alert">{{ error }}，可重新读取队列</p>
  </div>
</template>

<style scoped>
.notice { margin-bottom: 16px; overflow-wrap: anywhere; }
.notice strong { color: var(--ink); }
</style>
