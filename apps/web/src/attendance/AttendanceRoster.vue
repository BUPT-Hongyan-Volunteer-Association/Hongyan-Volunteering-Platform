<script setup lang="ts">
import type { PeopleSelection } from '../registrations/people-handoff';
import { computed, ref } from 'vue';
import { listActivityParticipants } from '@hongyan/contracts';
import { usePageRead } from '@hongyan/ui/usePageRead';
import Pager from '@hongyan/ui/Pager.vue';

const props = defineProps<{ activityId: string; carried?: PeopleSelection; purpose: 'attendance' | 'notice' | 'incident' }>();
const single = computed(() => props.purpose === 'incident');
const emit = defineEmits<{ denied: [] }>();
const studentIds = defineModel<string[]>({ required: true });
const selected = computed(() => new Set(studentIds.value));
const search = ref('');
const query = ref({ q: '', page: 1 });
const selectionNotice = ref('');
const { data: result, error, refresh } = usePageRead(query, async (signal) =>
  (await listActivityParticipants({
    path: { id: props.activityId },
    query: { page: query.value.page, page_size: 8, q: query.value.q || undefined, purpose: single.value ? 'incident' : undefined },
    signal, cache: 'no-store', throwOnError: true,
  })).data.data, () => emit('denied'));
defineExpose({ refresh });
const items = computed(() => result.value?.items ?? []);
const canSelect = (row: { has_active_registration: boolean }) => props.purpose !== 'notice' || row.has_active_registration;
const pageIds = computed(() => items.value.filter(canSelect).map(row => row.student_id));
const checkedCount = computed(() => pageIds.value.filter(id => selected.value.has(id)).length);

function showPage(page: number, q = query.value.q) {
  const newSearch = q !== query.value.q;
  if (!newSearch && page === query.value.page) return void refresh();
  if (studentIds.value.length && (single.value || (newSearch && props.purpose === 'attendance'))) {
    studentIds.value = [];
    selectionNotice.value = newSearch ? '搜索条件已变更，已清空选择' : '';
  }
  query.value = { q, page };
}
function choose(ids: string[], event: Event) {
  selectionNotice.value = '';
  if (single.value) studentIds.value = ids;
  else if ((event.target as HTMLInputElement).checked) studentIds.value = [...new Set([...studentIds.value, ...ids])];
  else studentIds.value = studentIds.value.filter(id => !ids.includes(id));
}
</script>

<template>
  <details v-if="carried" class="carried-people" open>
    <summary>{{ carried.from === 'notice' ? '核对本次指定接收人' : '核对从报名名单带入的学生' }}</summary>
    <ul><li v-for="p in carried.people.filter(p => selected.has(p.student_id))" :key="p.student_id">{{ p.student_name }} · {{ p.student_no }}</li></ul>
    <p v-if="carried.removed">已排除 {{ carried.removed }} 位不符合本次办理条件的学生。</p>
  </details>
  <div class="page-actions roster-search">
    <input
      type="search"
      :aria-label="single ? '搜索本活动人员' : '搜索报名人员'"
      placeholder="姓名或学号"
      v-model="search"
      @keydown.enter.prevent="showPage(1, search.trim())"
    />
    <button type="button" @click="showPage(1, search.trim())">搜索</button>
  </div>
  <div v-if="!single" class="page-actions">
    <span role="status" class="state-chip neutral">已选 {{ studentIds.length }} 人</span>
    <button v-if="studentIds.length" class="quiet" type="button" @click="studentIds = []">清空选择</button>
  </div>
  <p v-if="selectionNotice" role="status">{{ selectionNotice }}</p>
  <p v-if="error" role="alert">{{ error }} <button type="button" @click="refresh()">重读名单</button></p>
  <p v-else-if="!result" role="status">正在读取人员名单…</p>
  <p v-else-if="!result.total" role="status">{{ single ? '没有匹配的本活动人员' : '未找到报名人员' }}</p>
  <div v-if="items.length" class="choices">
    <label v-if="!single" class="select-page">
      <input
        type="checkbox"
        :checked="pageIds.length > 0 && checkedCount === pageIds.length"
        :disabled="!pageIds.length"
        :indeterminate="checkedCount > 0 && checkedCount < pageIds.length"
        @change="choose(pageIds, $event)"
      />
      选择本页
    </label>
    <label v-for="row in items" :key="row.student_id">
      <input :type="single ? 'radio' : 'checkbox'" :name="single ? 'incident-student' : undefined"
        :checked="selected.has(row.student_id)" :disabled="!canSelect(row) && !selected.has(row.student_id)"
        @change="choose([row.student_id], $event)" />
      <span>{{ row.student_name }} <small>{{ row.student_no }}</small></span>
    </label>
  </div>
  <Pager v-if="result && result.total > result.page_size" :page="query.page" :size="result.page_size"
    :total="result.total" @change="showPage" />
</template>

<style scoped>
.roster-search {
  margin-bottom: 8px;
}
.roster-search input {
  flex: 1;
  min-width: 0;
}
.choices {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(14rem, 100%), 1fr));
  margin-top: 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
}
.choices label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 6px 10px;
  cursor: pointer;
}
.choices label:has(input:checked) {
  background: var(--brand-tint);
}
.choices .select-page {
  grid-column: 1 / -1;
  border-bottom: 1px solid var(--line);
}
.choices small {
  color: var(--muted);
  overflow-wrap: anywhere;
}
</style>
