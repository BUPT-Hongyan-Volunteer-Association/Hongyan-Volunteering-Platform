<script setup lang="ts">
import { maxLength } from '@hongyan/contracts/fields';
import { onScopeDispose, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ApiError, createCommand, requestHourVoid, type HourRecord } from '@hongyan/contracts';
import HourLedger from '@hongyan/ui/HourLedger.vue';
import ConfirmAction from '@hongyan/ui/ConfirmAction.vue';
import { message, noAccess } from '@hongyan/ui/usePageRead';
const props = defineProps<{ writesPaused?: boolean }>();
const emit = defineEmits<{ denied: [] }>();
const route = useRoute(), router = useRouter();
const id = String(route.params.id), base = '/managed/' + id;
const scope = { type: 'activity_hours', activity_id: id } as const;
const ledger = ref<InstanceType<typeof HourLedger>>();
const record = ref<HourRecord>(), reason = ref(''), sending = ref(false), error = ref('');
const command = createCommand();
watch(record, () => { error.value = ''; reason.value = ''; command.confirmed(); });
watch(() => route.fullPath, () => { record.value = undefined; });
onScopeDispose(() => { record.value = undefined; });
function denied() { record.value = undefined; emit('denied'); }
async function submit() {
  const row = record.value;
  if (!row || props.writesPaused || sending.value || !reason.value.trim()) return;
  sending.value = true; error.value = '';
  const payload = { expected_version: row.version, reason: reason.value.trim() };
  try {
    const { data } = await requestHourVoid({ path: { id: row.id }, body: payload,
      headers: command.headers('request_hour_void', row.id, payload), throwOnError: true });
    if (record.value !== row) return;
    command.confirmed();
    await router.push({ path: base + '/batches/' + data.data.id, query: route.query.page ? { page: route.query.page } : {} });
  } catch (cause) {
    if (record.value !== row) return;
    error.value = message(cause);
    if (noAccess(cause)) { ledger.value?.clear(); denied(); }
    else if (cause instanceof ApiError && cause.status === 409) {
      command.confirmed();
      const note = error.value;
      record.value = undefined;
      await ledger.value?.refresh();
      error.value = note;
    }
  } finally { sending.value = false; }
}
</script>
<template>
  <HourLedger class="activity-ledger" ref="ledger" :scope="scope" :exports-paused="writesPaused" title="时长台账"
    :batch-base="base + '/batches'" :group-base="base + '/corrections'" @denied="denied">
    <template #actions="{ row }">
      <details v-if="row.status === 'current'"><summary>处理</summary><div class="page-actions">
        <button :disabled="writesPaused || sending" @click="record = row">申请撤销</button>
        <RouterLink class="button" :to="{ path: base + '/corrections', query: { new: '1', source_date: row.service_date, source_record: row.id } }">申请错账修复</RouterLink>
      </div></details>
    </template>
  </HourLedger>
  <p v-if="error && !record" role="alert">{{ error }}</p>
  <ConfirmAction v-if="record" auto-open title="申请撤销整笔时长"
    description="提交后由审核员复核。审核通过后，这笔时长将从有效台账中撤销。"
    confirm-label="提交撤销申请" :busy="sending" :disabled="writesPaused || !reason.trim()" :discard-changes="Boolean(reason)" :error="error"
    @close="record = undefined" @confirm="submit">
    <p>{{ record.student_name ?? record.student_no }} · {{ record.activity_title ?? record.activity_code }} · {{ record.service_date }} · {{ record.credited_hours }} 小时</p>
    <label class="void-reason">撤销原因<textarea v-model="reason" rows="2" :maxlength="maxLength.reason_action.reason" required :disabled="writesPaused || sending" /></label>
  </ConfirmAction>
</template>
<style scoped>
.activity-ledger :deep(.hour-filters) { margin-block: 28px 24px; gap: 16px 20px; }
.activity-ledger :deep(.hour-filters > div) { display: grid; gap: 6px; }
.activity-ledger :deep(.ledger-summary) { padding: 16px 20px; gap: 12px 20px; margin-bottom: 24px; }
.activity-ledger :deep(.ledger-summary > :last-child) { margin-inline-start: auto; }
@media (max-width: 700px) {
  .activity-ledger :deep(.hour-filters) { margin-block: 24px 20px; gap: 12px; }
  .activity-ledger :deep(.ledger-summary > :last-child) { margin-inline-start: 0; }
}
.void-reason { display: grid; gap: 6px; }
</style>
