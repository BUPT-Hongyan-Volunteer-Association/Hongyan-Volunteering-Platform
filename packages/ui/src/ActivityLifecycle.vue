<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue';
import { ApiError, cancelActivity, completeActivity, createCommand, type ManagedActivityDetail } from '@hongyan/contracts';
import { lastServiceEnd } from '@hongyan/contracts/activity';
import { localDateTime, statusLabels } from './activityDisplay';
import { message, noAccess } from './usePageRead';

const props = defineProps<{ detail: ManagedActivityDetail; paused?: boolean }>();
const emit = defineEmits<{ refresh: [notice?: string] }>();
const activity = computed(() => props.detail.activity);
const deadline = computed(() => lastServiceEnd((props.detail.published_snapshot ?? props.detail.working_snapshot).content.schedule));
const evaluated = computed(() => Date.parse(activity.value.state_evaluated_at!));
const ended = computed(() => deadline.value !== undefined && evaluated.value >= deadline.value);
const archive = computed(() => activity.value.status === 'archived' ? props.detail.published_snapshot?.content : undefined);
const published = computed(() => activity.value.status === 'published');
const open = computed(() => ['draft', 'pending_review', 'published'].includes(activity.value.status));
const dialog = ref<HTMLDialogElement>();
const action = ref<'cancel' | 'complete'>('cancel'), reason = ref(''), failure = ref(''), busy = ref(false);
const label = computed(() => action.value === 'cancel' ? '取消活动' : '标记结束');
const command = createCommand();
let reviewedVersion = 0, mounted = true;
onScopeDispose(() => { mounted = false; });
watch([deadline, evaluated], ([end, now], _old, cleanup) => {
  if (!open.value || end === undefined || !(end > now)) return;
  const timer = window.setTimeout(() => emit('refresh'), Math.min(end - now + 1, 2147483647));
  cleanup(() => window.clearTimeout(timer));
}, { immediate: true });
function confirm(actionName: typeof action.value) {
  reviewedVersion = activity.value.version;
  action.value = actionName;
  reason.value = failure.value = '';
  dialog.value?.showModal();
}
async function submit() {
  if (busy.value || props.paused) return;
  if (reviewedVersion !== activity.value.version) {
    dialog.value?.close();
    emit('refresh', '活动已变化，请核对当前版本后重新办理');
    return;
  }
  busy.value = true;
  failure.value = '';
  const path = { id: activity.value.id };
  try {
    const version = { expected_version: reviewedVersion };
    if (action.value === 'cancel') {
      const body = { ...version, reason: reason.value.trim() };
      await cancelActivity({ path, body, headers: command.headers('cancel_activity', path.id, body), throwOnError: true });
    } else {
      await completeActivity({ path, body: version, headers: command.headers('complete_activity', path.id, version), throwOnError: true });
    }
    command.confirmed();
    if (!mounted) return;
    dialog.value?.close();
    emit('refresh', action.value === 'cancel' ? '活动已取消' : '活动已结束');
  } catch (error) {
    if (!mounted) return;
    if (noAccess(error) || (error instanceof ApiError && error.status === 409)) {
      dialog.value?.close();
      emit('refresh', message(error));
    } else failure.value = message(error);
  } finally { busy.value = false; }
}
</script>
<template>
  <section class="lifecycle" aria-label="活动状态">
    <div class="page-actions">
      <span class="state-chip">{{ statusLabels[activity.status] }}</span>
      <span>活动版本 {{ activity.version }}</span>
      <button v-if="open && !ended" class="compact cancel" :disabled="paused || busy" @click="confirm('cancel')">取消活动</button>
      <button v-if="published" class="compact" :disabled="paused || busy || !ended" @click="confirm('complete')">标记结束</button>
    </div>
    <p v-if="published && deadline !== undefined">可标记结束时间（北京时间）<time :datetime="new Date(deadline).toISOString()">{{ localDateTime(new Date(deadline).toISOString()) }}</time></p>
    <p v-if="detail.cancellation_reason">取消原因 · {{ detail.cancellation_reason }}</p>
    <dl v-if="archive" class="archive">
      <template v-if="archive.schedule?.schedule_type === 'continuous'">
        <dt>实际开始（北京时间）</dt><dd><time :datetime="archive.schedule.starts_at">{{ localDateTime(archive.schedule.starts_at) }}</time></dd>
        <dt>实际结束（北京时间）</dt><dd><time :datetime="archive.schedule.ends_at">{{ localDateTime(archive.schedule.ends_at) }}</time></dd>
      </template>
      <dt>活动地点</dt><dd>{{ archive.location }}</dd>
      <dt>历史建档来源</dt><dd>{{ archive.description }}</dd>
    </dl>
    <dialog ref="dialog" aria-labelledby="lifecycle-title" @cancel="busy && $event.preventDefault()">
      <form @submit.prevent="submit">
        <h2 id="lifecycle-title">{{ label }}</h2>
        <p><strong>{{ activity.title }}</strong><br>{{ activity.activity_code }} · 活动版本 {{ reviewedVersion }}</p>
        <p>办理后将关闭招募，收尾待审版本及待处理的退出、恢复申请。已有报名决定和时长记录保留。</p>
        <label v-if="action === 'cancel'">取消原因<textarea v-model="reason" rows="3" required maxlength="2000" :disabled="busy" /></label>
        <p v-if="failure" role="alert">{{ failure }}</p>
        <div class="page-actions">
          <button type="button" :disabled="busy" @click="dialog?.close()">返回</button>
          <button class="primary" :disabled="paused || busy || (action === 'cancel' && !reason.trim())">{{ busy ? '正在提交…' : action === 'cancel' ? '确认取消活动' : '确认标记结束' }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>
<style scoped>
.lifecycle { margin-block: 12px 20px; }
.lifecycle > p { margin: 6px 0; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.lifecycle .cancel { color: var(--danger); }
dialog { width: min(28rem, calc(100vw - 32px)); padding: 20px; border: 1px solid var(--line); border-radius: var(--radius); color: var(--ink); }
dialog::backdrop { background: #17243a55; }
.archive { grid-template-columns: max-content minmax(0, 1fr); margin: 12px 0; gap: 6px 12px; }
.archive dd { overflow-wrap: anywhere; white-space: pre-wrap; }
dialog h2 { margin: 0; }
dialog label { display: grid; gap: 6px; }
dialog .page-actions { margin-top: 16px; justify-content: flex-end; }
</style>
