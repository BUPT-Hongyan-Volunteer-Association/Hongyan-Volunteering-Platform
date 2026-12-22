<script setup lang="ts">
import { maxLength } from '@hongyan/contracts/fields';
import ConfirmAction from './ConfirmAction.vue';
import { nextTick, ref } from 'vue';
import { ApiError, createCommand, removeActivityMember, type Activity, type ActivityMemberList } from '@hongyan/contracts';

const props = defineProps<{ activity: Activity; team: ActivityMemberList; canManage: boolean; paused: boolean }>();
const emit = defineEmits<{ saved: [string, ActivityMemberList]; refresh: [] }>();
type Member = ActivityMemberList['items'][number];
const dialog = ref<InstanceType<typeof ConfirmAction>>();
const selected = ref<Member>();
const version = ref(0), reason = ref(''), notice = ref(''), failure = ref(''), saving = ref(false);
const command = createCommand();

async function open(member: Member) {
  selected.value = member;
  version.value = props.team.version;
  reason.value = failure.value = notice.value = '';
  await nextTick();
  dialog.value?.showModal();
}

async function remove() {
  const member = selected.value;
  if (!member || !props.canManage || props.paused || saving.value || !reason.value.trim()) return;
  const id = props.activity.id;
  const body = { expected_version: version.value, reason: reason.value.trim() };
  saving.value = true;
  failure.value = '';
  try {
    const { data } = await removeActivityMember({ path: { id, account_id: member.account_id }, body,
      headers: command.headers('remove_activity_member', member.account_id, body), throwOnError: true });
    command.confirmed();
    dialog.value?.close();
    emit('saved', id, data.data);
    notice.value = '已从本活动移除' + member.display_name;
  } catch (e) {
    if (e instanceof ApiError && [401, 403, 404, 409].includes(e.status ?? 0)) {
      dialog.value?.close();
      notice.value = e.status === 409 ? '团队已变化，请重新核对成员后操作' : e.message;
      emit('refresh');
    } else failure.value = e instanceof ApiError ? e.message : '移除结果未确认，请重试';
  } finally { saving.value = false; }
}
</script>

<template>
  <div class="scroll-table member-list">
    <table aria-label="活动成员">
      <thead><tr><th scope="col">姓名</th><th scope="col">活动角色</th><th scope="col">学号</th><th v-if="canManage" scope="col">操作</th></tr></thead>
      <tbody><tr v-for="member in team.items" :key="member.account_id">
        <th scope="row">{{ member.display_name }}</th>
        <td class="role">{{ member.member_role === 'owner' ? '主负责人' : '协作者' }}</td>
        <td class="number">{{ member.student_no ?? '—' }}</td>
        <td v-if="canManage" class="action"><button v-if="member.member_role === 'collaborator'" class="remove" :disabled="paused"
          :aria-label="'移除协作者 ' + member.display_name" @click="open(member)">移除协作者</button></td>
      </tr></tbody>
    </table>
  </div>
  <p v-if="notice" role="status">{{ notice }}</p>
  <ConfirmAction ref="dialog" title="移除协作者" confirm-label="确认移除" busy-label="正在移除…"
    :description="`从「${activity.title}」移除 ${selected?.display_name ?? ''}${selected?.student_no ? '（' + selected.student_no + '）' : ''}？移除后，对方将失去本活动的管理权限。`"
    :busy="saving" :disabled="paused || !canManage || !reason.trim()" :discard-changes="!!reason" :error="failure" @confirm="remove">
    <label>移除原因<input v-model="reason" required :maxlength="maxLength.reason_action.reason" :disabled="saving" /></label>
  </ConfirmAction>
</template>

<style scoped>
.remove { color:var(--danger); }
@media (max-width: 700px) {
  .member-list thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .member-list table, .member-list tbody { display: block; }
  .member-list tbody tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 4px 8px;
    padding: 12px;
  }
  .member-list tr + tr { border-top: 1px solid var(--line); }
  .member-list tbody tr > * { position: static; padding: 0; border: 0; white-space: normal; overflow-wrap: anywhere; }
  .member-list .role { color: var(--muted); font-size: var(--text-small); }
  .member-list .number { grid-column: 1; font-variant-numeric: tabular-nums; }
  .member-list .number::before { content: '学号 '; color: var(--muted); }
  .member-list .action { grid-column: 2; grid-row: 1 / span 3; }
  .remove { padding-inline: 10px; }
}
label { display:grid; gap:6px; }
</style>
