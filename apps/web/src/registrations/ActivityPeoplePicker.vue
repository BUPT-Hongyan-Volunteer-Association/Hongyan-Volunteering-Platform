<script setup lang="ts">
import type { Participant, PeopleSelection } from './people-handoff';
import { computed, ref } from 'vue';
import { listActivityParticipants } from '@hongyan/contracts';
import { listSize, usePageRead } from '@hongyan/ui/usePageRead';
import Pager from '@hongyan/ui/Pager.vue';

const props = defineProps<{ activityId: string; carried?: PeopleSelection; purpose: 'notice' | 'incident' }>();

const emit = defineEmits<{ denied: [] }>();
const people = defineModel<Participant[]>({ required: true });
const original = computed(() => props.carried?.people === people.value ? props.carried : undefined);
const selected = computed(() => new Set(people.value.map(p => p.student_id)));
const search = ref('');
const query = ref({ q: '', page: 1 });
const selectionNotice = ref('');
const { data: result, error, refresh } = usePageRead(query, async (signal) =>
  (await listActivityParticipants({
    path: { id: props.activityId },
    query: { page: query.value.page, page_size: listSize.picker, q: query.value.q || undefined, purpose: props.purpose === 'incident' ? 'incident' : undefined },
    signal, cache: 'no-store', throwOnError: true,
  })).data.data, () => emit('denied'));
defineExpose({ refresh });
const items = computed(() => result.value?.items ?? []);
const canSelect = (row: Participant) => props.purpose === 'incident' || row.has_active_registration;
const selectable = computed(() => items.value.filter(canSelect));
const checkedCount = computed(() => selectable.value.filter(row => selected.value.has(row.student_id)).length);

function showPage(page: number, q = query.value.q) {
  const newSearch = q !== query.value.q;
  if (!newSearch && page === query.value.page) return void refresh();
  if (people.value.length && newSearch && props.purpose === 'incident') {
    people.value = [];
    selectionNotice.value = '搜索条件已变更，已清空选择';
  }
  query.value = { q, page };
}
function remove(rows: Participant[]) {
  const ids = new Set(rows.map(row => row.student_id));
  people.value = people.value.filter(row => !ids.has(row.student_id));
}
function choose(rows: Participant[], event: Event) {
  selectionNotice.value = '';
  if ((event.target as HTMLInputElement).checked)
    people.value = people.value.concat(rows.filter(row => !selected.value.has(row.student_id)));
  else remove(rows);
}
</script>

<template>
  <details v-if="people.length" class="carried-people" :open="!!original">
    <summary>{{ original?.from === 'notice' ? '核对本次指定接收人' : original ? '核对从报名名单带入的学生' : '核对已选人员' }}</summary>
    <ul>
      <li v-for="person in people" :key="person.student_id">
        {{ person.student_name }} · {{ person.student_no }}
        <button type="button" class="compact quiet" :aria-label="'移除 ' + person.student_no"
          @click="remove([person])">移除</button>
      </li>
    </ul>
    <p v-if="original?.removed">已排除 {{ original.removed }} 位不符合本次办理条件的学生</p>
  </details>
  <div class="page-actions roster-search">
    <input
      type="search"
      :aria-label="purpose === 'incident' ? '搜索本活动人员' : '搜索报名人员'"
      placeholder="姓名或学号"
      v-model="search"
      @keydown.enter.prevent="showPage(1, search.trim())"
    />
    <button type="button" @click="showPage(1, search.trim())">搜索</button>
  </div>
  <div class="page-actions">
    <span role="status" class="state-chip neutral">已选 {{ people.length }} 人</span>
    <button v-if="people.length" class="quiet" type="button" @click="people = []">清空选择</button>
  </div>
  <p v-if="selectionNotice" role="status">{{ selectionNotice }}</p>
  <p v-if="error" role="alert">{{ error }} <button type="button" @click="refresh()">重读名单</button></p>
  <p v-else-if="!result" role="status">正在读取人员名单…</p>
  <p v-else-if="!result.total" role="status">没有匹配的本活动人员</p>
  <div v-if="items.length" class="choices">
    <label class="select-page">
      <input
        type="checkbox"
        :checked="selectable.length > 0 && checkedCount === selectable.length"
        :disabled="!selectable.length"
        :indeterminate="checkedCount > 0 && checkedCount < selectable.length"
        @change="choose(selectable, $event)"
      />
      选择本页
    </label>
    <label v-for="row in items" :key="row.student_id">
      <input type="checkbox"
        :checked="selected.has(row.student_id)" :disabled="!canSelect(row) && !selected.has(row.student_id)"
        @change="choose([row], $event)" />
      <span>{{ row.student_name }} <small>{{ row.student_no }}</small></span>
    </label>
  </div>
  <Pager v-if="result && result.total > result.page_size" :page="query.page" :size="result.page_size"
    :total="result.total" @change="showPage" />
</template>

<style scoped>
.carried-people { margin-bottom: 12px; }
.carried-people ul { padding: 0; max-height: 14rem; overflow: auto; }
.carried-people li { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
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
