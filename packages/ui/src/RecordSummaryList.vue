<script lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
interface SummaryRecord {
  to?: import('vue-router').RouteLocationRaw;
  id: string;
  title: string;
  status: string;
  context?: string;
  summary: string;
  date?: string;
  datePrefix?: string;
  unread?: boolean;
}
</script>

<script setup lang="ts" generic="T extends SummaryRecord">
import UiIcon from './UiIcon.vue';

defineProps<{ records: T[] }>();
</script>

<template>
  <ul class="summary-list">
    <li v-for="row in records" :key="row.id" :class="{ unread: row.unread, linked: !!row.to }">
      <div class="summary-name">
        <div class="page-title">
          <strong>
            <RouterLink v-if="row.to" :id="'record-' + row.id" class="summary-link" :to="row.to">
              {{ row.title }} <UiIcon name="ArrowRight" />
            </RouterLink>
            <template v-else>{{ row.title }}</template>
          </strong>
          <span class="state-chip" :class="{ neutral: !row.unread }">{{ row.status }}</span>
        </div>
        <small v-if="row.context">{{ row.context }}</small>
      </div>
      <div class="summary-body">
        <span v-if="row.summary">{{ row.summary }}</span>
        <slot name="action" :row="row" />
      </div>
      <time :datetime="row.date">{{ row.datePrefix && row.date ? row.datePrefix + ' ' : '' }}{{ localDateTime(row.date) }}</time>
    </li>
  </ul>
</template>
<style scoped>
.summary-list {
  list-style: none;
  padding: 0;
  margin: 0;
  border-top: 1px solid var(--line);
}
.summary-list li {
  display: grid;
  grid-template-columns: minmax(12rem, 1fr) minmax(0, 1.8fr) auto;
  align-items: center;
  gap: var(--space-8) var(--space-24);
  border-bottom: 1px solid var(--line);
  padding: var(--space-16) var(--space-8) var(--space-16) var(--space-24);
  position: relative;
  overflow-wrap: anywhere;
}
.linked:hover, .linked:focus-within { background: var(--surface); }
.summary-link { color: var(--ink); }
.summary-link .ui-icon { width: 15px; }
.summary-link::after { content: ''; position: absolute; inset: 0; }
.linked .summary-name { position: static; }
.linked.unread .summary-name::before { left: 8px; top: 21px; }
.summary-name {
  position: relative;
}
.unread .summary-name::before {
  content: '';
  position: absolute;
  left: -18px;
  top: 8px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--brand);
}
.summary-name small,
time {
  color: var(--muted);
  font-size: var(--text-small);
}
.summary-name small {
  display: block;
  margin-top: 3px;
}
.summary-body > span {
  white-space: pre-line;
}
.summary-body {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-4) var(--space-12);
}
time {
  font-variant-numeric: tabular-nums;
}
@media (max-width: 899px) {
  .summary-list li {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .summary-body {
    grid-row: 2;
    grid-column: 1 / -1;
  }
  time {
    grid-row: 1;
    grid-column: 2;
  }
}
</style>
