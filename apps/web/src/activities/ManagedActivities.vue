<script setup lang="ts">
import { searchLength } from '@hongyan/contracts/fields';
import { isUnpublishedDraft, serviceDateText } from '@hongyan/contracts/activity';
import { computed, ref, watch } from 'vue';
import { ApiError, createCommand, deleteActivityDraft, listManagedActivities, type Activity, type Profile } from '@hongyan/contracts';
import { useRoute, useRouter } from 'vue-router';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import { activityPrimaryStatus } from '@hongyan/ui/activityDisplay';
import { noAccess, pageNumber } from '@hongyan/ui/usePageRead';
import { useActivityRead } from './useActivityRead';
import ConfirmAction from '@hongyan/ui/ConfirmAction.vue';
import Pager from '@hongyan/ui/Pager.vue';

const props = defineProps<{ profile: Profile }>();
const dialog = ref<InstanceType<typeof ConfirmAction>>();
const selected = ref<Activity>();
const deleting = ref(false), failure = ref(''), feedback = ref('');
const command = createCommand();
const route = useRoute(), router = useRouter();
const page = computed(() => pageNumber(route.query.page));
const term = computed(() => typeof route.query.q === 'string' ? route.query.q : '');
const search = ref(term.value);
watch(term, value => { search.value = value; });
const sourceQuery = computed(() => ({ page: page.value > 1 ? page.value : undefined, managed_q: term.value || undefined }));
function applySearch(q: string) {
  const target = { path: '/managed', query: { q: q.trim() || undefined } };
  if (router.resolve(target).fullPath === route.fullPath) return load();
  return router.push(target);
}
const { list: data, changing, loading, error, load, clear } = useActivityRead(async signal => {
  const { data } = await listManagedActivities({
    query: { scope: 'managed', projection: 'summary', q: term.value || undefined, page: page.value }, signal, throwOnError: true,
  });
  return data.data;
});
watch(data, page => {
  const draft = selected.value;
  if (!draft || page?.items.some(row => row.id === draft.id && isUnpublishedDraft(row) &&
    row.owner_account_id === props.profile.account_id && row.version === draft.version)) return;
  selected.value = undefined;
  dialog.value?.close();
}, { flush: 'sync' });
const actions = {
  edit: ['查看送审', 'EditPen'],
  roster: ['报名名单', 'Tickets'],
  incidents: ['异常登记', 'DocumentChecked'],
  batches: ['时长批次', 'Document'],
} as const;
function entries(activity: Activity): (keyof typeof actions)[] {
  if (activity.status === 'pending_review') return ['edit'];
  if (activity.status === 'completed' || activity.status === 'archived') return ['batches', 'roster'];
  if (activity.status === 'cancelled') return ['roster'];
  return activity.is_ongoing ? ['incidents', 'roster'] : ['roster', 'incidents'];
}
function openDelete(activity: Activity) {
  selected.value = activity;
  failure.value = feedback.value = '';
  dialog.value?.showModal();
}
async function confirmDelete() {
  const draft = selected.value;
  if (!draft || deleting.value) return;
  const body = { expected_version: draft.version };
  deleting.value = true;
  failure.value = '';
  try {
    await deleteActivityDraft({ path: { id: draft.id }, body,
      headers: command.headers('delete_activity_draft', draft.id, body), throwOnError: true });
    command.confirmed();
    dialog.value?.close();
    feedback.value = '已删除草稿「' + draft.title + '」';
    clear();
    await load();
  } catch (reason) {
    if (noAccess(reason) || (reason instanceof ApiError && reason.status === 409)) {
      if (noAccess(reason)) clear();
      dialog.value?.close();
      feedback.value = '草稿或权限已变化，请核对最新状态';
      await load();
    } else failure.value = reason instanceof Error ? reason.message : '删除结果未确认，请重试';
  } finally { deleting.value = false; }
}
</script>

<template>
  <div class="reading-area">
    <div class="page-heading">
      <div class="page-title">
        <h1>我的管理活动</h1>
        <span v-if="loading" role="status">正在读取活动…</span>
        <span v-else-if="data && !error" class="state-chip neutral">共 {{ data.total }} 项</span>
      </div>
    </div>
    <form class="page-actions managed-search" role="search" @submit.prevent="applySearch(search)">
      <label class="search-field">
        <UiIcon name="Search" />
        <input v-model="search" type="search" aria-label="搜索管理活动" placeholder="活动名称或编号" :maxlength="searchLength" />
      </label>
      <button class="primary">搜索</button>
      <button v-if="term" class="quiet" type="button" @click="applySearch('')">清除搜索</button>
    </form>
    <p v-if="feedback" role="status" class="notice">{{ feedback }}</p>
    <p v-if="error" role="alert">{{ error }} <button @click="load()">刷新</button></p>
    <div v-else-if="!loading && !data?.items.length" class="empty-state">
      <UiIcon name="FolderOpened" />
      <p>{{ term ? '没有匹配的管理活动' : '暂无可管理的活动' }}</p>
    </div>
    <ul v-else-if="data?.items.length" class="managed-list" :aria-busy="loading" :inert="changing">
      <li v-for="a in data.items" :key="a.id">
        <div class="managed-info">
          <div class="meta-line">{{ a.activity_code }}</div>
          <div class="page-title">
            <RouterLink :id="'managed-' + a.id" class="row-title" :to="{ path: '/managed/' + a.id + (isUnpublishedDraft(a) ? '/edit' : ''), query: sourceQuery }">
              {{ a.title }}<UiIcon name="ArrowRight" />
            </RouterLink>
            <span class="state-chip" :class="{ attention: a.has_pending_review }">{{
              activityPrimaryStatus(a)
            }}</span>
            <span v-if="a.has_pending_review && a.status !== 'pending_review'" class="state-chip attention">修订待审</span>
          </div>
          <div class="meta-line">
            <span v-if="a.location"
              ><UiIcon name="Location" />{{
                [a.campus, a.location].filter(Boolean).join(' · ')
              }}</span
            ><span><UiIcon name="Calendar" />{{ serviceDateText(a.schedule) }}</span>
          </div>
        </div>
        <div v-if="isUnpublishedDraft(a)" class="page-actions">
          <RouterLink class="button" :to="{ path: '/managed/' + a.id + '/edit', query: sourceQuery }">
            <UiIcon name="EditPen" />编辑送审
          </RouterLink>
          <button v-if="a.owner_account_id === props.profile.account_id" type="button" class="danger" @click="openDelete(a)">删除</button>
        </div>
        <div v-else class="page-actions">
          <RouterLink v-for="key in entries(a)" :key="key" :id="key + '-' + a.id" class="button compact"
            :to="{ path: '/managed/' + a.id + '/' + key, query: sourceQuery }">
            <UiIcon :name="actions[key][1]" />{{ actions[key][0] }}
          </RouterLink>
        </div>
      </li>
    </ul>
    <ConfirmAction ref="dialog" title="删除草稿" :description="`确定删除「${selected?.title}」？删除后无法恢复编辑。`"
      confirm-label="确认删除" busy-label="正在删除…" :busy="deleting" :error="failure" @close="selected = undefined" @confirm="confirmDelete" />
    <Pager
      v-if="data && !error && data.total > data.page_size"
      :page="page"
      :size="data.page_size"
      :total="data.total"
      @change="(next) => router.push({ query: { ...route.query, page: next } })"
    />
  </div>
</template>
<style scoped>
.managed-search {
  margin-bottom: var(--space-16);
  gap: var(--space-8);
}
.managed-search .search-field { flex: 1; max-width: 26rem; }
.managed-search .quiet { padding-inline: var(--space-8); }
.managed-list {
  list-style: none;
  padding: 0;
  margin: 0;
  border-top: 1px solid var(--line);
}
.managed-list li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-12) var(--space-24);
  padding: var(--space-16) 2px;
  border-bottom: 1px solid var(--line);
}
.managed-list li:focus-within { background: var(--surface); }
.managed-info .meta-line > span { min-width: 0; overflow-wrap: anywhere; }
.managed-info {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.row-title {
  color: var(--ink);
  font-size: 18px;
  display: inline-flex;
  align-items: center;
  gap: var(--space-4);
  min-height: var(--compact-height);
  font-weight: var(--weight-heading);
  text-decoration: none;
  overflow-wrap: anywhere;
}
.row-title:hover { color: var(--brand); background: var(--brand-tint); }
.row-title .ui-icon { width: 14px; }
@media (max-width: 700px), (pointer: coarse) { .row-title { min-height: 44px; } }
@media (max-width: 900px) {
  .managed-list li { grid-template-columns: minmax(0, 1fr); }
  .managed-list .page-actions { flex-wrap: nowrap; gap: var(--space-8); }
  .managed-list .page-actions > * { flex: 1; padding-inline: var(--space-8); }
}
</style>
