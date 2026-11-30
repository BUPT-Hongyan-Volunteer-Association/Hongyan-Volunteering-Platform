<script setup lang="ts">
import { computed } from 'vue';
import { navigation as nav } from './navigation';
import { getTaskOverview } from '@hongyan/contracts';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import { usePageRead } from '@hongyan/ui/usePageRead';
const tasks = [
  { ...nav.hours, label: '时长批次', count: 'hour_batches' },
  { ...nav.corrections, to: nav.corrections.to + '?group_status=pending_review', count: 'correction_groups' },
  { ...nav.incidents, to: nav.incidents.to + '?status=pending', count: 'incidents' },
  { ...nav.appeals, to: nav.appeals.to + '?appeal_status=pending', count: 'appeals' },
] as const;
const { data: overview, loading: busy, error, refresh: load } = usePageRead(() => true, async signal =>
  (await getTaskOverview({ signal, throwOnError: true })).data.data,
  () => window.dispatchEvent(new Event('hongyan-roles-changed')));
const rows = computed(() => overview.value?.items ?? []);
const total = computed(() => overview.value?.activity_reviews);
</script>

<template>
  <div class="reading-area">
    <h1>待办</h1>
    <section class="inbox-section">
      <div class="queue-heading">
        <div class="page-title">
          <UiIcon name="DocumentChecked" />
          <h2>活动待审</h2>
        </div>
        <RouterLink class="button compact" :to="nav.reviews.to"
          >查看活动审核队列<UiIcon name="ArrowRight"
        /></RouterLink>
      </div>
      <p v-if="busy" role="status">正在读取待审版本…</p>
      <p v-else-if="error" role="alert">{{ error }} <button @click="load()">重试</button></p>
      <template v-else-if="overview">
        <div class="queue-count" :class="{ empty: !total }">
          <span class="state-chip" v-if="total">待审 {{ total }} 项</span
          ><span v-else>暂无待审活动</span>
        </div>
        <div class="entry-list" v-if="rows.length">
          <RouterLink v-for="r in rows" :key="r.id" :to="'/reviews/' + r.id"
            ><strong>{{ r.title }}</strong>
            <span class="row-end"
              ><span>版本 {{ r.revision }}</span
              ><UiIcon name="ArrowRight"
            /></span>
          </RouterLink>
        </div>
      </template>
    </section>
    <section class="inbox-section">
      <div class="queue-heading">
        <div class="page-title">
          <UiIcon name="Files" />
          <h2>其他审核待办</h2>
        </div>
      </div>
      <div class="entry-list">
        <RouterLink v-for="item in tasks" :key="item.to" :to="item.to"
          >{{ item.label }}
          <span class="row-end"
            ><span v-if="overview" class="state-chip" :class="{ neutral: !overview[item.count] }">待处理 {{ overview[item.count] }} 项</span
            ><UiIcon name="ArrowRight"
          /></span>
        </RouterLink>
      </div>
    </section>
  </div>
</template>
<style scoped>
.inbox-section + .inbox-section {
  margin-top: 32px;
}
.queue-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
}
.queue-heading .page-title > .ui-icon {
  color: var(--brand);
}
.queue-count {
  margin-bottom: 10px;
}
.queue-count.empty {
  background: var(--surface);
  padding: 16px;
  color: var(--muted);
}
.entry-list strong {
  font-weight: 550;
}
</style>
