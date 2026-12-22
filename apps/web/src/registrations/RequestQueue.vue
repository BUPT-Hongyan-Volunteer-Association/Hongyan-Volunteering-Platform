<script setup lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
import { maxLength } from '@hongyan/contracts/fields';
import { computed, onScopeDispose, ref, watch } from 'vue';
import {
  ApiError, createCommand, createExitRequest, createRestorationRequest, listMyExitRequests,
  listMyRestorationRequests, withdrawExitRequest, withdrawRestorationRequest,
  type ExitRequest, type Registration,
} from '@hongyan/contracts';
import Pager from '@hongyan/ui/Pager.vue';
import ConfirmAction from '@hongyan/ui/ConfirmAction.vue';
import { listSize, pageCount, message, noAccess, usePageRead } from '@hongyan/ui/usePageRead';
import { requestKinds, requestStates, type RequestKind } from './labels';

const props = defineProps<{ registration: Registration; writesPaused?: boolean }>();
const emit = defineEmits<{ denied: []; changed: [message: string] }>();
const formKind = computed<RequestKind>(() => props.registration.status === 'exited' ? 'restoration' : 'exit');
const published = computed(() => props.registration.activity_status === 'published');
const canApply = computed(() => formKind.value === 'exit' ? props.registration.can_request_exit : props.registration.can_request_restoration);
const pendingKind = computed<RequestKind | undefined>(() => {
  if (props.registration.pending_exit_request_id) return 'exit';
  if (props.registration.pending_restoration_request_id) return 'restoration';
});
const historyKind = ref<RequestKind>(pendingKind.value ?? (props.registration.restoration_request_used ? 'restoration' : 'exit'));
const page = ref(1), reason = ref(''), error = ref(''), busy = ref(false), conflict = ref(false);
const command = createCommand();
let mounted = true;
onScopeDispose(() => { mounted = false; });
// 新申请和历史页以同一次报名回读为准，避免先展示可撤回的申请却仍有旧提交入口。
watch(pendingKind, kind => {
  if (kind) {
    historyKind.value = kind;
    page.value = 1;
  }
});
watch(historyKind, () => { page.value = 1; }, { flush: 'sync' });
watch(formKind, () => { reason.value = ''; error.value = ''; });
const { data: queue, loading, error: readError, refresh: reload, clear } = usePageRead(
  () => [historyKind.value, page.value, props.registration],
  async signal => (await (historyKind.value === 'exit' ? listMyExitRequests : listMyRestorationRequests)({
    query: { activity_id: props.registration.activity_id, registration_id: props.registration.id, page: page.value, page_size: listSize.summary },
    signal, throwOnError: true,
  })).data.data, () => emit('denied'),
);
watch(queue, result => {
  if (!result) return;
  page.value = Math.min(page.value, pageCount(result));
  conflict.value = false;
});
const paused = computed(() => props.writesPaused || loading.value || busy.value || conflict.value || !queue.value);
const dialog = ref<InstanceType<typeof ConfirmAction>>();
const selectedRequest = ref<ExitRequest>();
const withdrawalDescription = computed(() => {
  const r = props.registration;
  const target = [r.activity_title || '本活动', r.item_label].filter(Boolean).join(' · ');
  const consequence = historyKind.value === 'exit' ? '你将保留原录取名额。' : '你将保持已退出状态，这次恢复机会已经使用，撤回后无法再申请。';
  return `确定撤回「${target}」的${requestKinds[historyKind.value]}？${consequence}`;
});
function openWithdrawal(row: ExitRequest) {
  selectedRequest.value = row;
  error.value = '';
  dialog.value?.showModal();
}
async function act(row?: ExitRequest) {
  if (paused.value || (!row && (!canApply.value || !reason.value.trim()))) return;
  const registration = props.registration, type = row ? historyKind.value : formKind.value;
  const id = row?.id ?? registration.id;
  busy.value = true;
  error.value = '';
  try {
    if (row) {
      const body = { expected_version: row.version };
      const write = type === 'exit' ? withdrawExitRequest : withdrawRestorationRequest;
      await write({ path: { id }, body, headers: command.headers('withdraw', id, body), throwOnError: true });
    } else {
      const body = { registration_id: id, expected_registration_version: registration.version, reason: reason.value.trim() };
      await (type === 'exit' ? createExitRequest : createRestorationRequest)({
        body, headers: command.headers(type, id, body), throwOnError: true,
      });
    }
    command.confirmed();
    if (!mounted || registration.id !== props.registration.id) return;
    dialog.value?.close();
    reason.value = '';
    emit('changed', requestKinds[type] + (row ? '已撤回' : '已提交'));
  } catch (e) {
    if (!mounted || registration.id !== props.registration.id) return;
    error.value = message(e);
    if (noAccess(e)) return emit('denied');
    conflict.value = e instanceof ApiError && e.status === 409;
    if (conflict.value) clear();
  } finally { busy.value = false; }
}
</script>
<template>
  <section class="my-requests">
    <form v-if="canApply" @submit.prevent="act()">
      <h2>{{ requestKinds[formKind] }}</h2>
      <p v-if="formKind === 'restoration'">这条报名只能申请恢复一次，提交后即用掉机会。审批期间不占名额，负责人批准后恢复原录取。</p>
      <p v-else>退出获批前保留录取名额。{{ registration.restoration_request_used ? '这条报名已使用恢复机会，再次退出后无法申请恢复。' : '批准退出后可申请恢复一次。' }}</p>
      <label>申请原因<textarea v-model="reason" rows="3" required :maxlength="maxLength.exit_request_input.reason" /></label>
      <button class="primary" :disabled="paused || !reason.trim()">申请{{ formKind === 'exit' ? (registration.item_id ? '退出该报名项' : '退出整项活动') : '恢复报名' }}</button>
    </form>
    <p v-else-if="published && registration.pending_restoration_request_id">恢复申请正在等待负责人处理，审批期间不占名额。</p>
    <p v-else-if="published && registration.pending_exit_request_id">退出申请正在等待负责人处理，当前仍保留录取名额。</p>
    <p v-else-if="published && formKind === 'restoration'">{{ registration.restoration_request_used
      ? '这条报名的恢复机会已用完。' : '当前已停止办理恢复申请。' }}</p>
    <h2>申请记录</h2>
    <div v-if="registration.restoration_request_used" class="request-tabs" role="group" aria-label="申请记录类型">
      <button v-for="(name, k) in requestKinds" :key="k" :aria-pressed="historyKind === k" :disabled="busy" @click="historyKind = k">
        {{ name }}记录
      </button>
    </div>
    <p v-if="error" role="alert">{{ error }} <button v-if="conflict" @click="emit('changed', '')">刷新复核</button></p>
    <p v-if="readError" role="alert">{{ readError }} <button @click="reload()">重新读取申请</button></p>
    <p v-else-if="loading" role="status">正在读取申请记录…</p>
    <template v-else-if="queue">
      <p v-if="!queue.items.length" class="empty">暂无{{ requestKinds[historyKind] }}记录</p>
      <article v-for="row in queue.items" :key="row.id">
        <div class="page-title"><strong>{{ requestKinds[historyKind] }}</strong><span class="state-chip">{{ requestStates[row.status] }}</span></div>
        <p>{{ row.reason }}</p><small v-if="row.created_at">{{ localDateTime(row.created_at) }}</small>
        <p v-if="row.decision_reason">处理说明 · {{ row.decision_reason }}</p>
        <div v-if="published && row.status === 'pending'" class="page-actions"><button :disabled="paused" @click="openWithdrawal(row)">撤回{{ requestKinds[historyKind] }}</button></div>
      </article>
      <Pager v-if="queue.total > queue.page_size" :page="page" :total="queue.total" :size="queue.page_size" @change="page = $event" />
      <ConfirmAction ref="dialog" :title="'撤回' + requestKinds[historyKind]" :description="withdrawalDescription" confirm-label="确认撤回"
        :busy="busy" :disabled="paused" :error="error" @confirm="selectedRequest && act(selectedRequest)" />
    </template>
  </section>
</template>
<style scoped>
.my-requests { margin-top: 24px; max-width: 40rem; overflow-wrap: anywhere; }
.request-tabs { display: flex; gap: 20px; border-bottom: 1px solid var(--line); margin-bottom: 18px; }
.request-tabs button { border: none; border-radius: 0; padding-inline: 2px; color: var(--muted); }
.request-tabs button[aria-pressed='true'] { color: var(--brand); box-shadow: inset 0 -3px var(--brand); font-weight: 650; }
form label { display: grid; gap: 6px; margin-block: 12px; font-weight: 600; }
textarea { width: 100%; }
.empty, small { color: var(--muted); }
article { border-bottom: 1px solid var(--line); padding-block: 12px; }
article p { white-space: pre-wrap; }
article .page-actions { margin-top: 8px; }
</style>
