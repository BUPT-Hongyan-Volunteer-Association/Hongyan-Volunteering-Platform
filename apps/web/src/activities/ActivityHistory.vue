<script setup lang="ts">
import { ref } from 'vue';
import {
  getActivityRevision,
  listActivityRevisions,
} from '@hongyan/contracts';
import ActivitySnapshot from '@hongyan/ui/ActivitySnapshot.vue';
import Pager from '@hongyan/ui/Pager.vue';
import { revisionLabels } from '@hongyan/ui/activityDisplay';
import { usePageRead } from '@hongyan/ui/usePageRead';

const props = defineProps<{ id: string }>();
const emit = defineEmits<{ denied: [] }>();
const page = ref(1), revision = ref(0);
const { data: history, loading, error: listError, refresh: readPage, clear: clearList } = usePageRead(null,
  async signal => (await listActivityRevisions({ path: { id: props.id }, query: { page: page.value }, signal, throwOnError: true })).data.data,
  () => emit('denied'),
);
const { data: viewed, error: detailError, refresh: readRevision, clear: clearDetail } = usePageRead(null,
  async signal => (await getActivityRevision({ path: { id: props.id, revision: revision.value }, signal, throwOnError: true })).data.data,
  () => { clearList(); emit('denied'); },
);
function loadPage(next: number) {
  page.value = next;
  clearDetail();
  detailError.value = '';
  void readPage();
}
function inspect(next: number) {
  revision.value = next;
  void readRevision();
}
function toggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open && !history.value && !loading.value)
    void loadPage(page.value);
}
</script>

<template>
  <details class="history" @toggle="toggle">
    <summary>版本历史</summary>
    <p v-if="loading" role="status">正在读取版本…</p>
    <p v-if="listError || detailError" role="alert">
      {{ listError || detailError }} <button @click="loadPage(page)">重新读取版本</button>
    </p>
    <template v-if="history">
      <div class="page-actions">
        <button
          v-for="v in history.items"
          :key="v.revision"
          :aria-pressed="viewed?.revision === v.revision"
          @click="inspect(v.revision)"
        >
          版本 {{ v.revision }} · {{ revisionLabels[v.revision_state] }}
        </button>
      </div>
      <Pager
        v-if="history.total > history.page_size"
        :page="history.page"
        :size="history.page_size"
        :total="history.total"
        @change="loadPage"
      />
      <ActivitySnapshot v-if="viewed" :content="viewed.content" />
    </template>
  </details>
</template>

<style scoped>
.history {
  padding: 12px 0;
  border-top: 1px solid var(--line);
}
.history .page-actions {
  margin-top: 10px;
}
.history button[aria-pressed='true'] {
  background: var(--brand-tint);
  border-color: var(--brand);
}
</style>
