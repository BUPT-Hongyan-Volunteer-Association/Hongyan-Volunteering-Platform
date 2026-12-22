<script setup lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getActivityReview, listActivityReviewSummaries, reviewActivity, type Profile } from '@hongyan/contracts';
import StatusFilter from '@hongyan/ui/StatusFilter.vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import ActivitySnapshot from '@hongyan/ui/ActivitySnapshot.vue';
import { fieldLabel, fieldValue } from '@hongyan/ui/activityFields';
import { reviewLabels } from '@hongyan/ui/activityDisplay';
import RecordWorkspace from '@hongyan/ui/RecordWorkspace.vue';
import { usePageRead } from '@hongyan/ui/usePageRead';
import { useReviewAction } from '@hongyan/ui/useReviewAction';
import Pager from '@hongyan/ui/Pager.vue';
import ReviewReceipt from '../ReviewReceipt.vue';
import { useReviewQueue } from '../useReviewQueue';
import { navigation } from '../navigation';

const props = defineProps<{ profile: Profile }>();
const route = useRoute(), router = useRouter();
const entry = navigation.reviews;
const status = computed(() => String(route.query.status || entry.query.status) as 'pending' | 'approved' | 'rejected');
const { id, page, queue, queueError, queueLoading, loadQueue, clearQueue, back, next } = useReviewQueue(
  entry, status, async (signal, page) => (await listActivityReviewSummaries({
    query: { status: status.value, page }, signal, throwOnError: true,
  })).data.data, error => denied(error),
);
const { data: review, error, loading, refresh: load, clear } = usePageRead(id, async signal =>
  id.value ? (await getActivityReview({ path: { id: id.value }, signal, throwOnError: true })).data.data : undefined,
  error => denied(error),
);
const visibleChanges = computed(() => review.value?.changes.filter(change => change.field_path !== 'schedule.schedule_type') ?? []);
const canDecide = computed(() => review.value?.is_current_pending && review.value.status === 'pending'
  && review.value.submitted_by !== props.profile.account_id);
const { reason, problem, result, paused, submit, denied } = useReviewAction({
  scope: () => id.value,
  version: () => review.value?.version,
  paused: () => loading.value || queueLoading.value,
  clear() { clear(); clearQueue(); },
  refresh() { void loadQueue(false); if (id.value) void load(false); },
  conflict() { void load(); },
});

function scheduleReturn() {
  const origin = window.history.state?.scheduleReturn;
  if (typeof origin === 'string' && /^\/schedule(?:\?|$)/.test(origin))
    return { path: '/schedule', query: router.resolve(origin).query, state: { scheduleNotice: result.value } };
}
function decide(decision: 'approved' | 'rejected') {
  const current = review.value;
  if (!current || !canDecide.value || paused.value) return;
  if (decision === 'rejected' && !reason.value.trim()) {
    problem.value = '请填写驳回原因';
    return;
  }
  const body = { decision, expected_version: current.version, reason: reason.value.trim() };
  void submit(async command => (await reviewActivity({
    path: { id: current.id }, headers: command.headers('decide', current.id, body), body, throwOnError: true,
  })).data.data, saved => {
    review.value = saved;
    result.value = saved.status === 'approved' ? '已批准发布' : '已驳回';
  });
}
</script>

<template>
  <div class="page-heading" v-if="route.meta.section !== 'inbox'">
    <h1>{{ entry.label }}</h1>
    <RouterLink
      v-if="id"
      class="button"
      :to="scheduleReturn() || back"
      ><UiIcon name="ArrowLeft" />{{ scheduleReturn() ? '返回日程' : '返回审核队列' }}</RouterLink
    >
  </div>
  <ReviewReceipt v-if="result" :result="result" :loading="queueLoading" :error="queueError" @next="next">
    <span v-if="review">{{ review.snapshot.content.title }} · 版本 {{ review.revision }}</span>
  </ReviewReceipt>
  <p v-if="error" role="alert">读取最新数据失败：{{ error }} <button @click="load()">刷新</button></p>
  <p v-else-if="problem" role="alert">{{ problem }} <button v-if="!review" @click="load()">刷新</button></p>
  <RecordWorkspace :selected="!!id">
    <template #list>
      <StatusFilter v-if="!id" label="审核状态" :model-value="status"
        :options="{ pending: reviewLabels.pending, approved: reviewLabels.approved, rejected: reviewLabels.rejected }"
        @update:model-value="router.push({ path: entry.to, query: { status: $event, page: 1 } })" />
      <p v-if="queueError" role="alert">
        {{ queueError }} <button @click="loadQueue()">重新读取队列</button>
      </p>
      <p v-else-if="queueLoading && !queue" role="status">正在读取审核队列…</p>
      <div v-else-if="queue?.items.length" class="entry-list reading-area">
        <RouterLink
          v-for="r in queue.items"
          :key="r.id"
          :aria-current="id === r.id ? 'true' : undefined"
          :to="{ path: entry.to + '/' + r.id, query: route.query }"
          :id="'review-' + r.id"
        >
          <span class="item-icon"><UiIcon name="DocumentChecked" /></span>
          <div>
            <strong>{{ r.title }} <span>· 版本 {{ r.revision }}</span></strong>
            <small v-if="r.created_at">送审 {{ localDateTime(r.created_at) }}</small>
          </div>
          <span class="row-end"
            ><span class="state-chip" :class="{ attention: r.status === 'pending' && !(result && r.id === id) }">{{
              reviewLabels[review?.id === r.id ? review.status : r.status]
            }}</span
            ><UiIcon name="ArrowRight"
          /></span>
        </RouterLink>
      </div>
      <div v-else class="empty-state">
        <UiIcon name="CircleCheck" />
        <p>暂无匹配的审核</p>
      </div>
      <Pager
        v-if="queue && queue.total > queue.page_size && !queueError"
        :page="page"
        :size="queue.page_size"
        :total="queue.total"
        @change="(p) => router.push({ path: entry.to, query: { ...route.query, page: p } })"
      />
    </template>
    <template #detail>
      <p v-if="loading && !review" role="status">正在读取审核详情…</p>
      <article v-if="review" class="review-detail">
        <div class="page-title">
          <h2>{{ review.snapshot.content.title }} · 送审版本 {{ review.revision }}</h2>
          <span class="state-chip" :class="{ attention: review.status === 'pending' }">{{
            reviewLabels[review.status]
          }}</span>
        </div>
        <p class="meta-line">
          {{
            review.previous_published_snapshot
              ? '原公开版本 ' + review.previous_published_snapshot.revision
              : '首次发布，尚无公开版本'
          }}
        </p>
        <section v-if="review.previous_published_snapshot" class="diff">
          <h3>逐字段差异</h3>
          <dl v-if="visibleChanges.length">
            <template v-for="c in visibleChanges" :key="c.field_path"
              ><dt>{{ fieldLabel(c.field_path) }}</dt>
              <dd>
                <span>{{ fieldValue(c.field_path, JSON.parse(c.before_value), review.previous_published_snapshot.content) }}</span> →
                <strong>{{ fieldValue(c.field_path, JSON.parse(c.after_value), review.snapshot.content) }}</strong>
              </dd>
            </template>
          </dl>
          <p v-else>与原公开版本一致</p>
        </section>
        <section v-if="review.item_availability?.length" aria-label="报名人数汇总">
          <h3>报名人数汇总 · {{ review.published_registration_revision == null ? '送审版 ' + review.revision : '当前公开版 ' + review.published_registration_revision }}</h3>
          <div class="scroll-table record-table-stacked inventory-table" tabindex="0" aria-label="各报名项人数"><table>
            <thead><tr><th scope="col">报名项</th><th scope="col">待处理</th><th scope="col">已录取 / 名额</th><th scope="col">候补 / 名额</th></tr></thead>
            <tbody><tr v-for="item in review.item_availability" :key="item.item_id || 'whole'">
              <th scope="row">{{ item.item_label }}</th>
              <td data-label="待处理">{{ item.submitted_count }}</td>
              <td data-label="已录取 / 名额">{{ item.accepted_count }} / {{ item.capacity }}</td>
              <td data-label="候补 / 名额">{{ item.waitlisted_count }} / {{ item.waitlist_capacity }}</td>
            </tr></tbody>
          </table></div>
        </section>
        <details :open="!review.previous_published_snapshot">
          <summary>冻结内容</summary>
          <ActivitySnapshot :content="review.snapshot.content" />
        </details>
        <details v-if="review.previous_published_snapshot">
          <summary>原公开内容</summary>
          <ActivitySnapshot :content="review.previous_published_snapshot.content" />
        </details>
        <form v-if="canDecide" class="decision-form" @submit.prevent="decide('approved')">
          <label>审核意见（驳回必填）<textarea v-model="reason" rows="2" :disabled="paused" /></label>
          <div class="page-actions">
            <button type="button" :disabled="paused" @click="decide('rejected')">驳回</button>
            <button class="primary" type="submit" :disabled="paused">
              <UiIcon name="Check" />批准发布
            </button>
          </div>
        </form>
        <p v-else class="notice">
          当前审核只读 · {{ reviewLabels[review.status] }} {{ review.reason }}
        </p>
      </article>
    </template>
  </RecordWorkspace>
</template>
<style scoped>
.entry-list strong span { white-space: nowrap; }
.entry-list small {
  display: block;
  color: var(--muted);
  font-size: 13px;
}
.review-detail > .meta-line {
  margin: 8px 0 20px;
}
.review-detail details {
  border-top: 1px solid var(--line);
  padding-block: 10px;
}
.review-detail summary {
  display: list-item;
  align-content: center;
  padding: 4px 0;
}
.diff {
  padding: 16px;
  background: var(--surface);
  border-radius: var(--radius);
  margin-bottom: 18px;
}
.diff dl {
  margin: 8px 0 0;
  font-size: 14px;
  grid-template-columns: minmax(6em, 20%) minmax(0, 1fr);
}
.diff dd {
  white-space: pre-line;
}
.diff dd span {
  color: var(--muted);
}
.diff dd strong {
  color: var(--brand);
  font-weight: 550;
}
.inventory-table th[scope="row"] {
  max-width: 22rem;
  white-space: normal;
  overflow-wrap: anywhere;
}
.decision-form {
  padding-top: 16px;
  border-top: 1px solid var(--line);
}
.decision-form label {
  display: grid;
  gap: 6px;
}
.decision-form .page-actions {
  margin-top: 12px;
  justify-content: flex-end;
}
</style>
