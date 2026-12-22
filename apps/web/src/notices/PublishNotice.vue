<script setup lang="ts">
import { maxLength } from '@hongyan/contracts/fields';
import { peopleHandoff } from '../registrations/people-handoff';
import { inject, computed, onScopeDispose, ref, watch } from 'vue';
import { ApiError, createCommand, isCsrfMismatch, publishNotice, type Notice, type NoticeInput } from '@hongyan/contracts';
import { useFormSession } from '@hongyan/ui/formSession';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import DiscardFormButton from '@hongyan/ui/DiscardFormButton.vue';
import { message, noAccess } from '@hongyan/ui/usePageRead';
import ActivityPeoplePicker from '../registrations/ActivityPeoplePicker.vue';

const props = defineProps<{ activityId: string; writesPaused?: boolean; gathering: boolean; source?: Notice | null }>();
const emit = defineEmits<{ published: [id: string, selected?: string[]]; cancel: []; denied: []; refreshSource: [] }>();
const title = ref(''), body = ref(''), requiresAck = ref(true);
const carried = ref(!props.gathering ? inject(peopleHandoff)?.take('notice') : undefined);
const mode = ref<NoticeInput['recipient_mode']>(carried.value ? 'selected' : 'accepted');
const students = ref(carried.value?.people ?? []);
const roster = ref<InstanceType<typeof ActivityPeoplePicker>>();
const sending = ref(false), error = ref('');
watch(mode, () => {
  carried.value = undefined;
  students.value = [];
  error.value = '';
});
const heading = computed(() => props.gathering ? (props.source ? '更新当前集合信息' : '发布集合信息') : '发布通知');
const conflictedSource = ref<string>();
const stale = computed(() => conflictedSource.value !== undefined && conflictedSource.value === (props.source?.id ?? ''));
const initialSource = ref<Notice | null>();
watch(() => props.source, source => {
  if (!props.gathering || initialSource.value !== undefined || source === undefined) return;
  initialSource.value = source;
  if (source) {
    title.value = source.title;
    body.value = source.body;
    requiresAck.value = source.requires_ack;
  }
}, { immediate: true });
const dirty = computed(() => title.value !== (initialSource.value?.title ?? '') ||
  body.value !== (initialSource.value?.body ?? '') || requiresAck.value !== (initialSource.value?.requires_ack ?? true) ||
  mode.value !== 'accepted' || students.value.length > 0);
const command = createCommand();
const { recover } = useFormSession();
let active = true;
onScopeDispose(() => { active = false; });

async function submit() {
  if (sending.value || props.writesPaused || (props.gathering && (props.source === undefined || stale.value))) return;
  const input: NoticeInput = {
    notice_kind: props.gathering ? 'gathering' : 'other', title: title.value.trim(), body: body.value.trim(),
    ...(props.gathering && props.source && { supersedes_id: props.source.id }),
    requires_ack: requiresAck.value, recipient_mode: mode.value,
    ...(mode.value === 'selected' && { recipient_student_ids: students.value.map(p => p.student_id) }),
  };
  sending.value = true;
  conflictedSource.value = undefined;
  error.value = '';
  try {
    const { data } = await publishNotice({
      path: { id: props.activityId }, body: input, throwOnError: true,
      headers: command.headers('publish_notice', props.activityId, input),
    });
    command.confirmed();
    if (active) emit('published', data.data.id, input.recipient_student_ids);
  } catch (reason) {
    if (!active) return;
    if (isCsrfMismatch(reason)) {
      const state = await recover();
      if (active) error.value = state === 'ready' ? '会话已更新，请核对接收范围后重试' : '暂时无法核验会话，请重试';
      return;
    }
    error.value = message(reason);
    if (props.gathering && reason instanceof ApiError && reason.body?.code === 'version_conflict') {
      conflictedSource.value = props.source?.id ?? '';
    }
    if (reason instanceof ApiError && input.recipient_student_ids) {
      const invalidRows = new Set(reason.body?.details?.filter(d => d.code === 'ineligible_recipient').map(d => d.row));
      if (invalidRows.size) {
        students.value = students.value.filter((_, index) => !invalidRows.has(index + 1));
        error.value += '。已从选择中移除，请核对后再发布';
        void roster.value?.refresh();
      }
    }
    if (noAccess(reason) || (props.gathering && reason instanceof ApiError && reason.body?.code === 'invalid_state')) emit('denied');
  } finally { sending.value = false; }
}
</script>
<template>
  <form class="publish-form" @submit.prevent="submit">
    <h3 v-if="!gathering || source !== undefined">{{ heading }}</h3>
    <p v-if="conflictedSource !== undefined && source && !stale" class="notice" role="status">
      已读取第 {{ source.information_version }} 版，请对照当前内容核对下方草稿。
      <strong>{{ source.title }}</strong><span class="notice-body">{{ source.body }}</span>
    </p>
    <fieldset v-if="!gathering || source !== undefined" :disabled="sending || writesPaused">
      <p v-if="gathering" class="meta-line">已录取人员<span v-if="source">· 正在更新第 {{ source.information_version }} 版</span></p>
      <label>通知标题<input required :maxlength="maxLength.notice_input.title" v-model="title" /></label>
      <label>通知正文<textarea required :maxlength="maxLength.notice_input.body" rows="5" v-model="body" /></label>
      <label v-if="!gathering">接收范围
        <UiSelect label="接收范围" v-model="mode" :disabled="sending || writesPaused" :options="[
          { value: 'accepted', label: '已录取人员' },
          { value: 'all_applicants', label: '全部有效报名人员' },
          { value: 'selected', label: '指定人员' },
        ]" />
      </label>
      <fieldset v-if="mode === 'selected'">
        <legend>选择接收人</legend>
        <ActivityPeoplePicker :carried="carried" ref="roster" v-model="students" :activity-id="activityId" purpose="notice" @denied="$emit('denied')" />
      </fieldset>
      <label class="ack-option"><input type="checkbox" v-model="requiresAck" />需要学生确认</label>
      <div class="page-actions">
        <button class="primary" :disabled="stale || !title.trim() || !body.trim() || (mode === 'selected' && !students.length)">发布</button>
        <DiscardFormButton :dirty="dirty" :disabled="sending || writesPaused" @discard="emit('cancel')" />
      </div>
    </fieldset>
    <p v-if="error && (conflictedSource === undefined || stale)" role="alert">
      {{ error }} <button v-if="stale" type="button" @click="$emit('refreshSource')">重读当前集合信息</button>
    </p>
  </form>
</template>
<style scoped>
.publish-form { max-width: 44rem; }
.publish-form > fieldset { display: grid; gap: 16px; padding: 0; margin: 0; border: 0; }
.publish-form > fieldset > label { display: grid; gap: 6px; }
.publish-form .notice strong, .publish-form .notice-body { display: block; margin: 4px 0; }
.publish-form textarea { resize: vertical; }
.publish-form :deep(.platform-select) { --select-width: 12rem; }
.publish-form > fieldset > .ack-option { display: flex; align-items: center; }
</style>
