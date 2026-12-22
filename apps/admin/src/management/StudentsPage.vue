<script setup lang="ts">
import { pageSize, searchLength } from '@hongyan/contracts/fields';
import { computed, ref, watch } from 'vue';
import { onListReturn } from '@hongyan/ui/onPageReturn';
import { useRoute, useRouter } from 'vue-router';
import Pager from '@hongyan/ui/Pager.vue';
import StatusFilter from '@hongyan/ui/StatusFilter.vue';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import ExportButton from '@hongyan/ui/ExportButton.vue';
import { useIdSelection } from '@hongyan/ui/useSelection';
import { onPageOverflow, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';
import { listStudents } from '@hongyan/contracts';

const route = useRoute(),
  router = useRouter();
const size = pageSize.default;
const search = ref('');
const appliedSearch = computed(() => typeof route.query.q === 'string' ? route.query.q.trim() : '');
const searchChanged = computed(() => search.value.trim() !== appliedSearch.value);
const page = computed(() => pageNumber(route.query.page));
const status = computed(
  () => String(route.query.status ?? 'all') as 'all' | 'active' | 'inactive',
);
const selectedGrade = computed(() => String(route.query.grade ?? 'all'));
const { data, loading, error, refresh: load } = usePageRead(() => route.query, async signal =>
  (await listStudents({ query: {
    q: appliedSearch.value || undefined,
    grade: selectedGrade.value === 'all' ? undefined : selectedGrade.value,
    status: status.value === 'all' ? undefined : status.value,
    page: page.value, page_size: size, include_management: true,
  }, signal, throwOnError: true })).data.data, () => {
    clearSelection();
    window.dispatchEvent(new Event('hongyan-roles-changed'));
  });
const rows = computed(() => data.value?.items ?? []);
const total = computed(() => data.value?.total ?? 0);
onListReturn(data);
const {
  selected,
  pageIds: pageStudents,
  pageChecked,
  pageIndeterminate,
  togglePage,
  clear: clearSelection,
} = useIdSelection(() => rows.value.map((row) => row.id));
const exportInput = computed(() => ({
  type: 'admin_students' as const,
  q: appliedSearch.value || undefined,
  grade: selectedGrade.value !== 'all' ? selectedGrade.value : undefined,
  account_status: status.value !== 'all' ? status.value : undefined,
}));
const selectedExportInput = computed(() => ({
  type: 'admin_students' as const,
  student_ids: [...selected.value],
}));
const gradeChoices = computed(() => [
  { value: 'all', label: '全部年级' },
  ...(data.value?.grade_options ?? []).map((grade) => ({ value: grade, label: grade + '级' })),
]);

watch(appliedSearch, q => { search.value = q; }, { immediate: true });
function apply() {
  const query = {
    q: search.value.trim() || undefined,
    grade: selectedGrade.value === 'all' ? undefined : selectedGrade.value,
    status: status.value === 'all' ? undefined : status.value,
    page: 1,
  };
  if (router.resolve({ query }).fullPath === route.fullPath) return load();
  return router.push({ query });
}
function setFilter(field: 'grade' | 'status', value: string) {
  void router.push({
    query: { ...route.query, [field]: value === 'all' ? undefined : value, page: 1 },
  });
}
watch(
  [
    () => route.query.q,
    () => route.query.grade,
    () => route.query.status,
  ],
  clearSelection,
);
function goPage(next: number) {
  void router.push({ query: { ...route.query, page: next } });
}
onPageOverflow(data);
</script>

<template>
  <div class="page-heading">
    <div class="page-title">
      <h1>学生档案</h1>
      <span class="state-chip neutral">共 {{ total }} 人</span>
    </div>
    <div class="page-actions">
      <RouterLink class="button primary" to="/manage/imports">导入学生名单建档</RouterLink>
      <ExportButton :input="exportInput" :disabled="loading || !data || searchChanged" @recheck="load()" />
      <ExportButton
        :input="selectedExportInput"
        :disabled="loading || !data || !selected.size"
        :create-label="'导出所选学生' + (selected.size ? '（' + selected.size + '）' : '')"
        download-label="下载所选学生"
        @recheck="load()"
      />
    </div>
  </div>
  <form class="filter-bar" @submit.prevent="apply">
    <label>学号或姓名<input v-model="search" type="search" :maxlength="searchLength" placeholder="输入学号或姓名" /></label>
    <label class="filter-select">年级
      <UiSelect :model-value="selectedGrade" label="年级" :options="gradeChoices" @update:model-value="setFilter('grade', $event)" />
    </label>
    <StatusFilter label="账号状态" :model-value="status" :options="{ all: '全部', active: '启用', inactive: '停用' }"
      @update:model-value="setFilter('status', $event)" />
    <button class="primary" type="submit">查询</button>
  </form>
  <p v-if="searchChanged" role="status">学号或姓名已修改，请先查询再批量导出</p>
  <p v-if="error" role="alert">{{ error }} <button type="button" @click="load()">重试读取</button></p>
  <p v-else-if="loading" role="status">正在读取学生档案…</p>
  <template v-else>
    <div v-if="rows.length" class="scroll-table students">
      <table>
        <caption>学生档案</caption>
        <thead>
          <tr>
            <th scope="col" class="select-cell">
              <label v-if="pageStudents.length"><input
                type="checkbox"
                aria-label="选择本页学生"
                :checked="pageChecked"
                :indeterminate="pageIndeterminate"
                @change="togglePage(($event.target as HTMLInputElement).checked)"
              /><span>选择本页学生</span></label>
            </th>
            <th scope="col">学号</th>
            <th scope="col">姓名</th>
            <th scope="col">年级</th>
            <th scope="col">班级</th>
            <th scope="col">学院</th>
            <th scope="col">账号状态</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="student in rows" :key="student.id">
            <td class="select-cell">
              <label><input
                type="checkbox"
                :aria-label="'选择学生 ' + student.student_no"
                :value="student.id"
                v-model="selected"
              /></label>
            </td>
            <th scope="row">{{ student.student_no }}</th>
            <td class="name"><RouterLink :id="'student-' + student.id" :to="{ path: '/manage/students/' + student.id + '/detail',
              query: { students: route.fullPath } }" :aria-label="'查看' + student.name + '的学生详情'">{{ student.name }}</RouterLink></td>
            <td class="info" data-label="年级">{{ student.grade ? student.grade + '级' : '—' }}</td>
            <td class="info" data-label="班级"><span>{{ student.class_name || '—' }}</span></td>
            <td class="info" data-label="学院"><span>{{ student.college || '—' }}</span></td>
            <td class="account-status">
              <span class="state-chip" :class="{ neutral: student.status !== 'active' }">
                {{ student.status === 'active' ? '启用' : '停用' }}
              </span>
            </td>
            <td class="actions"><div class="page-actions">
              <RouterLink v-if="student.can_manage" :id="'account-' + student.account_id" class="button compact" :to="{ path: '/manage/accounts/' + student.account_id, query: { students: route.fullPath } }"
                :aria-label="'核对' + student.name + '的账号'">核对账号</RouterLink>
              <RouterLink v-if="student.can_manage" :id="'profile-' + student.student_no" class="button compact" :to="{ path: '/manage/students/' + student.student_no + '/edit', query: { students: route.fullPath } }">修正资料</RouterLink>
              <RouterLink :id="'hours-' + student.id" class="button compact" :to="{ path: '/manage/students/' + student.id + '/hours', query: { name: student.name, students: route.fullPath } }">查看时长</RouterLink>
            </div></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty-state">
      <p>没有匹配的学生档案</p>
    </div>
    <Pager v-if="data && total > data.page_size" :page="page" :size="data.page_size" :total="total" @change="goPage" />
  </template>
</template>

<style scoped>
.filter-bar .filter-select {
  --select-width: 10rem;
}
.students .select-cell { width: 44px; min-width: 44px; padding: 0; }
.select-cell label {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  cursor: pointer;
}
.select-cell input { margin: 0; }
.select-cell span { display: none; }
.actions .page-actions { gap: 6px; }
@media (min-width: 701px) {
  .students { scroll-padding-left: 10rem; }
  .actions .page-actions { flex-wrap: nowrap; }
  .actions a { padding-inline: 8px; }
  .students tbody th { position: sticky; left: 44px; background: white; }
  .students thead th:nth-child(2) { position: sticky; left: 44px; }
  .name a, .info span {
    display: inline-block;
    width: max-content;
    max-width: 11em;
    white-space: normal;
    overflow-wrap: anywhere;
  }
}
@media (max-width: 700px) {
  .filter-bar label:first-child { flex: 1 1 8rem; }
  .filter-bar label:first-child input { width: 100%; }
  .filter-bar .filter-select { --select-width: 8.25rem; }
  .students table, .students thead, .students tbody, .students thead tr { display: block; }
  .students caption, .students thead th:not(.select-cell) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .students thead .select-cell { display: block; width: 100%; }
  .students thead label { justify-content: start; gap: 14px; padding-left: 14px; }
  .select-cell span { display: inline; }
  .students tbody tr {
    display: grid;
    grid-template-columns: 44px minmax(0, 1fr) auto;
    align-items: center;
    padding: 4px 12px 12px 0;
  }
  .students tbody tr + tr { border-top: 1px solid var(--line); }
  .students tbody tr > * { position: static; padding: 0; border: 0; white-space: normal; overflow-wrap: anywhere; }
  .students .name { grid-column: 2; grid-row: 1; font-weight: var(--weight-medium); }
  .name a { display: flex; align-items: center; min-height: 44px; }
  .students .account-status { grid-column: 3; grid-row: 1; }
  .students tbody th, .students .info { grid-column: 2 / -1; }
  .students .info { display: grid; grid-template-columns: 2.75em 1fr; }
  .info::before { content: attr(data-label); color: var(--muted); }
  .students .actions { grid-column: 1 / -1; padding: 8px 0 0 12px; }
  .actions a { flex: 1; padding-inline: 4px; white-space: nowrap; }
}
</style>
