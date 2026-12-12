<script setup lang="ts">
import './notices.css';
import { peopleHandoff } from '../registrations/people-handoff';
import { computed, inject, ref, onScopeDispose, watch } from 'vue';
import PublishNotice from './PublishNotice.vue';
import { useRoute, useRouter } from 'vue-router';
import { ApiError, getCurrentGatheringNotice, listActivityNotices, listNoticeReceipts, type ExportInput } from '@hongyan/contracts';
import RecordWorkspace from '@hongyan/ui/RecordWorkspace.vue';
import Pager from '@hongyan/ui/Pager.vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import ExportButton from '@hongyan/ui/ExportButton.vue';
import { localDateTime } from '@hongyan/ui/activityDisplay';
import { onPageOverflow, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';

const props = defineProps<{ writesPaused?: boolean; canPublishGathering: boolean }>();
const emit = defineEmits<{ denied: [] }>();
const route = useRoute(),
  router = useRouter();
const activityId = computed(() => String(route.params.id));
const item = computed(() => String(route.params.item || ''));
const page = computed(() => pageNumber(route.query.notice_page));
const receiptIndex = computed(() => pageNumber(route.query.receipt_page));
const listQuery = computed(() => ({
  page: route.query.page,
  notice_page: route.query.notice_page,
}));
const listPath = computed(() => '/managed/' + activityId.value + '/notices');
const compose = computed(() => {
  if (item.value) return;
  if (route.query.compose === '1') return 'other';
  return route.query.compose === 'gathering' ? 'gathering' : undefined;
});
const publishedId = ref('');
const handoff = inject(peopleHandoff);
const publishedStudents = ref<string[]>([]);
const handoffError = ref(''), moving = ref(false);
let mounted = true;
onScopeDispose(() => { mounted = false; });
watch(item, id => {
  handoffError.value = '';
  if (id !== publishedId.value) publishedStudents.value = [];
});
async function startAttendance() {
  const id = item.value;
  if (moving.value || props.writesPaused || !id || id !== publishedId.value) return;
  moving.value = true; handoffError.value = '';
  try {
    await handoff?.open('incidents', publishedStudents.value, () => mounted && item.value === id);
  } catch (reason) {
    if (mounted && item.value === id) {
      handoffError.value = reason instanceof Error ? reason.message : '未能读取接收人，请重试';
      if (reason instanceof ApiError && [401,403,404].includes(reason.status ?? 0)) emit('denied');
    }
  } finally { moving.value = false; }
}
function published(id: string, selected: string[] = []) {
  publishedStudents.value = selected;
  publishedId.value = id;
  void router.replace({ path: listPath.value + '/' + id, query: { page: route.query.page } });
}
const { data: source, error: sourceError, refresh: readSource } = usePageRead(
  () => [activityId.value, compose.value, props.canPublishGathering],
  async signal => {
    if (compose.value && (compose.value === 'other' || !props.canPublishGathering)) return;
    try {
      return (await getCurrentGatheringNotice({ path: { id: activityId.value }, signal, throwOnError: true })).data.data;
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 404 && reason.body?.code === 'notice_not_found') return null;
      throw reason;
    }
  },
  () => emit('denied'),
);

const {
  data: listing,
  loading: listingLoading,
  error,
  refresh,
} = usePageRead(
  () => compose.value ? '' : [activityId.value, item.value, page.value].join('/'),
  async (signal) => {
    if (compose.value) return;
    const path = { id: activityId.value },
      id = item.value;
    const { data } = await listActivityNotices({
      path,
      query: { page: page.value, page_size: 10 },
      signal,
      throwOnError: true,
    });
    let selected = data.data.items.find((n) => n.id === id);
    if (id && !selected) {
      selected = (
        await listActivityNotices({
          path,
          query: { notice_id: id },
          signal,
          throwOnError: true,
        })
      ).data.data.items[0];
    }
    return { page: data.data, selected };
  },
  () => emit('denied'),
);
const current = computed(() => listing.value?.selected);
const isGatheringSource = computed(() => current.value?.notice_kind === 'gathering' && !current.value.source_notice_id);
const receiptScope = computed({
  get: () => (route.query.receipts === 'all' || (!route.query.receipts && (!current.value?.is_current || !current.value.requires_ack)) ? 'all' : 'pending'),
  set: receipts => void router.push({ query: { ...listQuery.value, receipts } }),
});
const {
  data: receipts,
  loading,
  error: receiptError,
  refresh: refreshReceipts,
} = usePageRead(
  () => [current.value?.id, receiptIndex.value, receiptScope.value].join('/'),
  async (signal) => {
    const notice = current.value;
    if (!notice) return;
    const path = { id: notice.id },
      pending = receiptScope.value === 'pending';
    const [rows, count] = await Promise.all([
      listNoticeReceipts({
        path,
        query: { page: receiptIndex.value, page_size: 20, follow_up_only: pending },
        signal,
        throwOnError: true,
      }),
      !pending && notice.is_current && notice.requires_ack
        ? listNoticeReceipts({
            path,
            query: { page_size: 1, follow_up_only: true },
            signal,
            throwOnError: true,
          })
        : undefined,
    ]);
    return {
      ...rows.data.data,
      pending: pending ? rows.data.data.total : (count?.data.data.total ?? 0),
    };
  },
  () => {
    emit('denied');
    void refresh(false);
  },
);
onPageOverflow(receipts, last => {
  void router.replace({ query: { ...route.query, receipt_page: last > 1 ? String(last) : undefined } });
});
const receiptExportInput = computed<ExportInput>(() => ({
  type: 'notice_receipts',
  notice_id: current.value?.id ?? '',
  follow_up_only: receiptScope.value === 'pending',
}));
async function reloadReceipts() {
  await refresh(false);
  if (current.value) await refreshReceipts();
}
</script>

<template>
  <section :class="{ 'reading-area': !item }">
    <div class="page-heading inline-actions">
      <h2>通知与回执</h2>
      <div v-if="!compose" class="page-actions">
        <RouterLink class="button primary" :to="{ path: listPath, query: { ...listQuery, compose: '1' } }">发布通知</RouterLink>
        <RouterLink v-if="canPublishGathering && source !== undefined" class="button" :to="{ path: listPath, query: { ...listQuery, compose: 'gathering' } }">
          {{ source ? '更新当前集合信息' : '发布集合信息' }}
        </RouterLink>
        <RouterLink v-if="source && source.id !== item" class="button" :to="{ path: listPath + '/' + source.id, query: listQuery }">
          查看当前集合回执 · 第 {{ source.information_version }} 版
        </RouterLink>
      </div>
    </div>
    <p v-if="sourceError" role="alert">{{ sourceError }} <button @click="readSource()">重读当前集合信息</button></p>
    <p v-else-if="compose === 'gathering' && canPublishGathering && source === undefined" role="status">正在读取当前集合信息…</p>
    <p v-if="publishedId && publishedId === item" role="status">通知已发布</p>
    <div v-if="compose === 'gathering' && !canPublishGathering">
      <p role="status">仅已发布且尚未收尾的活动可发布集合信息</p>
      <RouterLink class="button" :to="{ path: listPath, query: listQuery }">返回通知列表</RouterLink>
    </div>
    <PublishNotice v-else-if="compose" :key="compose" :activity-id="activityId" :writes-paused="writesPaused"
      :gathering="compose === 'gathering'" :source="source" @refresh-source="readSource()" @published="published"
      @cancel="router.replace({ path: listPath, query: listQuery })" @denied="emit('denied')" />
    <p v-else-if="error" role="alert">{{ error }} <button @click="refresh()">重新读取</button></p>
    <p v-else-if="!listing" class="notice-loading" role="status">正在读取通知…</p>
    <RecordWorkspace v-else :selected="!!item">
      <template #list>
        <div v-if="listing.page.items.length" class="entry-list notice-queue">
          <RouterLink
            v-for="row in listing.page.items"
            :key="row.id"
            :aria-current="row.id === item ? 'true' : undefined"
            :to="{ path: listPath + '/' + row.id, query: listQuery }"
          >
            <div>
              <strong>{{ row.title }}</strong>
              <div class="meta-line">
                <template v-if="row.notice_kind === 'gathering'">{{ row.source_notice_id ? '集合补发' : '集合信息' }} · </template>
                {{ localDateTime(row.published_at) }} 发布 · 第 {{ row.information_version }} 版 ·
                接收 {{ row.recipient_count }} 人
              </div>
            </div>
            <span class="row-end"><span class="state-chip">{{ row.is_current ? '当前有效' : '已被替代' }}</span><UiIcon name="ArrowRight" /></span>
          </RouterLink>
        </div>
        <p v-else>本活动还没有发出过通知</p>
        <Pager
          v-if="page > 1 || listing.page.total > listing.page.page_size"
          :page="page"
          :size="listing.page.page_size"
          :total="listing.page.total"
          @change="
            (n) =>
              $router.push({
                path: listPath,
                query: { ...listQuery, notice_page: n },
              })
          "
        />
      </template>

      <template #detail>
        <RouterLink
          class="back-link"
          :to="{ path: listPath, query: listQuery }"
        >
          <UiIcon name="ArrowLeft" />返回通知列表
        </RouterLink>

        <section v-if="current">
          <h2>{{ current.title }}</h2>
          <div class="meta-line">
            {{ localDateTime(current.published_at) }} 发布 · 第 {{ current.information_version }} 版
          </div>
          <p class="notice-body">{{ current.body }}</p>
          <button v-if="current.id === publishedId && publishedStudents.length" :disabled="moving || writesPaused"
            @click="startAttendance">为本次指定接收人登记异常</button>
          <p v-if="handoffError" role="alert">{{ handoffError }}</p>
          <h3>接收人回执</h3>
          <p v-if="receipts" class="receipt-summary">
            {{ isGatheringSource ? '本版首发接收' : '接收' }} {{ current.recipient_count }} 人 · 待跟进 {{ receipts.pending }} 人
          </p>
          <div class="row-actions">
            <UiSelect
              label="回执范围"
              v-model="receiptScope"
              :options="[
                { value: 'pending', label: '待跟进' },
                { value: 'all', label: isGatheringSource ? '本版首发接收人' : '全部接收人' },
              ]"
            />
            <button :disabled="loading || listingLoading" @click="reloadReceipts">刷新回执</button>
            <ExportButton
              :input="receiptExportInput"
              :disabled="listingLoading || loading || writesPaused || !receipts"
              @recheck="refreshReceipts"
            />
          </div>
          <p v-if="receiptError" role="alert">{{ receiptError }}</p>
          <p v-else-if="!receipts" role="status">正在读取回执…</p>
          <template v-else>
            <div v-if="receipts.items.length" class="scroll-table">
              <table>
                <thead>
                  <tr>
                    <th>学号</th>
                    <th>姓名</th>
                    <th>状态</th>
                    <th>已读时间</th>
                    <th>确认时间</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in receipts.items" :key="row.student_id">
                    <td>{{ row.student_no }}</td>
                    <td>{{ row.student_name }}</td>
                    <td>
                      {{
                        row.status === 'acknowledged'
                          ? '已确认'
                          : row.status === 'read'
                            ? (current.requires_ack ? '已读未确认' : '已读')
                            : '未读'
                      }}
                    </td>
                    <td>{{ row.read_at ? localDateTime(row.read_at) : '—' }}</td>
                    <td>{{ row.acknowledged_at ? localDateTime(row.acknowledged_at) : '—' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else>
              {{ receiptScope === 'pending' ? '当前没有需要跟进的接收人' : '这条通知没有接收人' }}
            </p>
            <Pager
              v-if="receiptIndex > 1 || receipts.total > receipts.page_size"
              :page="receiptIndex"
              :size="receipts.page_size"
              :total="receipts.total"
              @change="(n) => $router.push({ query: { ...route.query, receipt_page: n } })"
            />

          </template>
          <p v-if="!current.is_current" class="notice-hint">
            这条通知已被后续版本替代，回执仅作为历史记录保留
          </p>
        </section>
        <p v-else>未找到该通知</p>
      </template>
    </RecordWorkspace>
  </section>
</template>

<style scoped>
.notice-loading {
  animation: reveal-loading 180ms step-end;
}
@keyframes reveal-loading {
  from { visibility: hidden; }
  to { visibility: visible; }
}
.receipt-summary {
  margin: 4px 0 12px;
  color: #666;
}
.row-actions :deep(.platform-select) {
  --select-width: 11rem;
}
.row-actions {
  display: flex;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
  margin: 12px 0;
}
</style>
