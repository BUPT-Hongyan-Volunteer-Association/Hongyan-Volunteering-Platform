<script setup lang="ts">
import { getTaskOverview } from '@hongyan/contracts';
import { usePageRead } from '@hongyan/ui/usePageRead';
import { onPageReturn } from '@hongyan/ui/onPageReturn';
import { navigation, queues } from './navigation';

defineProps<{ current: string }>();
const { data, error, refresh } = usePageRead(() => true, async signal =>
  (await getTaskOverview({ signal, throwOnError: true })).data.data,
  () => window.dispatchEvent(new Event('hongyan-roles-changed')));
onPageReturn(() => void refresh(false));
defineExpose({ refresh });
</script>

<template>
  <h1 v-if="$route.meta.section === 'inbox'">{{ navigation.inbox.label }}</h1>
  <nav aria-label="审核待办" class="tasks">
    <RouterLink v-for="item in queues" :key="item.to" :to="{ path: item.to, query: item.query }"
      :aria-current="current === item.to ? 'true' : undefined">
      {{ item.label }}
      <strong v-if="data">待审 {{ data[item.count] }} 项</strong>
      <span v-else>{{ error ? '暂时无法读取' : '读取中…' }}</span>
    </RouterLink>
  </nav>
  <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重读待办数量</button></p>
</template>

<style scoped>
.tasks {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr));
  gap: 8px;
  margin-bottom: 24px;
  max-width: var(--reading-width);
}
.tasks a {
  display: grid;
  gap: 4px;
  padding: 10px 12px;
  font-size: 14px;
  color: var(--muted);
  text-decoration: none;
  border-radius: var(--radius);
  background: var(--surface);
}
.tasks a:hover, .tasks a[aria-current] { color: var(--brand); background: var(--brand-tint); }
.tasks a[aria-current] { box-shadow: inset 0 -3px #f1c64b; }
.tasks strong { color: var(--ink); font-size: 16px; }
@media (max-width: 700px) {
  .tasks { grid-template-columns: repeat(auto-fit, minmax(6rem, 1fr)); }
  .tasks a { padding: 8px; min-height: 44px; }
  .tasks strong { font-size: 14px; }
}
</style>
