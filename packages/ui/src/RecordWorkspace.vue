<script setup lang="ts">
defineProps<{ selected: boolean }>();
</script>
<template>
  <div class="record-workspace" :class="{ 'has-detail': selected }">
    <div class="record-list-pane"><slot name="list" /></div>
    <div v-if="selected" class="record-detail-pane"><slot name="detail" /></div>
  </div>
</template>
<style scoped>
.record-list-pane,
.record-detail-pane {
  min-width: 0;
}
@media (max-width: 1023px) {
  .has-detail > .record-list-pane {
    display: none;
  }
}
@media (min-width: 1024px) {
  .record-workspace.has-detail {
    display: grid;
    grid-template-columns: minmax(14rem, min(30%, 22rem)) minmax(0, 1fr);
    align-items: start;
  }
  .has-detail > .record-list-pane {
    padding-right: clamp(16px, 2vw, 32px);
    container-type: inline-size;
  }
  .has-detail > .record-detail-pane {
    padding-left: clamp(18px, 2.5vw, 40px);
    border-left: 1px solid var(--line);
  }
}
@container (max-width: 22rem) {
  .record-list-pane :deep(.status-filter) {
    width: 100%;
    margin-bottom: var(--space-12);
  }
  .record-list-pane :deep(.status-options) {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(4.2em, 1fr));
    width: 100%;
    border: 0;
    border-radius: 0;
    background: transparent;
    gap: var(--space-4);
    overflow: visible;
  }
  .record-list-pane :deep(.status-options button) {
    padding-inline: 3px;
    font-size: var(--text-small);
    border: 1px solid var(--field-line);
    border-radius: var(--radius);
  }
}
</style>
