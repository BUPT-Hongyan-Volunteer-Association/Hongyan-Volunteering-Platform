<script setup lang="ts">
import { maxLength } from '@hongyan/contracts/fields';
import { computed, nextTick, ref } from 'vue';
import {
  ApiError, createCommand, isCsrfMismatch, resetPassword, setAccountStatus, updateStudent,
  type AccountStatusPatch, type AccountSummary, type Student,
} from '@hongyan/contracts';
import DiscardFormButton from '@hongyan/ui/DiscardFormButton.vue';
import { noAccess } from '@hongyan/ui/usePageRead';

const props = defineProps<{ account: AccountSummary; self: boolean; kind: 'credential' | 'status' }>();
const emit = defineEmits<{
  saved: [AccountSummary]; studentSaved: [Student];
  reload: []; denied: [id: string]; sessionMismatch: [id: string];
}>();
const credential = computed(() => props.kind === 'credential');
const issuing = computed(() => credential.value && props.account.credential_pending === true);
const disabling = computed(() => props.account.status === 'active');
const action = computed(() => {
  if (credential.value) return issuing.value ? '签发临时凭证' : '重置登录凭证';
  return disabling.value ? '停用账号' : '启用账号';
});
const confirmLabel = computed(() => {
  if (credential.value) return issuing.value ? '确认签发' : '确认重置';
  return disabling.value ? '确认停用' : '确认启用';
});
const needsVerification = computed(() => credential.value || (!!props.account.student_id && !disabling.value));
const opener = ref<HTMLButtonElement>();
const editing = ref(false), verified = ref(false), busy = ref(false), stale = ref(false);
const reason = ref(''), error = ref(''), temporaryPassword = ref('');
const ready = computed(() => !!reason.value.trim() && (!needsVerification.value || verified.value));
const command = createCommand();

function open() {
  temporaryPassword.value = issuing.value ? 'T9' + crypto.randomUUID().replaceAll('-', '') : '';
  verified.value = false;
  reason.value = error.value = '';
  editing.value = true;
}
async function discard() {
  editing.value = verified.value = false;
  temporaryPassword.value = reason.value = '';
  await nextTick();
  // WebKit 关闭确认框后需要先确认新挂载的按钮已参与布局。
  if (opener.value?.getClientRects().length) opener.value.focus();
}

async function saveCredential(account: AccountSummary) {
  const id = account.account_id;
  const body = { expected_version: account.version, reason: reason.value.trim(),
    ...(issuing.value && { temporary_password: temporaryPassword.value }) };
  const { data } = await resetPassword({ path: { id }, body,
    headers: command.headers('reset_password', id, body), throwOnError: true });
  command.confirmed();
  if (!Number.isSafeInteger(data.data.version)) { emit('reload'); return; }
  emit('saved', { ...account, version: data.data.version, credential_pending: !issuing.value });
}

async function saveStatus(account: AccountSummary) {
  const id = account.account_id, studentId = account.student_id;
  const body: AccountStatusPatch = {
    expected_version: account.version, status: disabling.value ? 'inactive' : 'active', reason: reason.value.trim(),
  };
  if (studentId) {
    const version = account.student_version;
    if (version === undefined) { stale.value = true; error.value = '请重新读取学生档案版本'; return; }
    const patch = { ...body, expected_version: version, ...(needsVerification.value && { pilot_scope_verified: verified.value }) };
    const { data } = await updateStudent({ path: { id: studentId }, body: patch,
      headers: command.headers('update_student', studentId, patch), throwOnError: true });
    command.confirmed();
    emit('studentSaved', data.data);
  } else {
    const { data } = await setAccountStatus({ path: { id }, body,
      headers: command.headers('set_account_status', id, body), throwOnError: true });
    command.confirmed();
    emit('saved', data.data);
  }
}

async function submit() {
  if (busy.value || stale.value || !ready.value) return;
  const account = props.account;
  busy.value = true;
  error.value = '';
  try {
    if (credential.value) await saveCredential(account);
    else await saveStatus(account);
  } catch (e) {
    if (isCsrfMismatch(e)) { emit('sessionMismatch', account.account_id); return; }
    if (noAccess(e)) { emit('denied', account.account_id); return; }
    stale.value = e instanceof ApiError && e.body?.code === 'version_conflict';
    error.value = e instanceof ApiError ? e.message : '操作结果未确认，请重试';
  } finally { busy.value = false; }
}
</script>

<template>
  <button v-if="!editing" ref="opener" @click="open">{{ action }}</button>
  <form v-else @submit.prevent="submit">
    <fieldset class="form-section" :disabled="busy || stale">
      <legend>{{ action }} · {{ account.display_name }}（{{ account.username }}）</legend>
      <template v-if="credential">
        <template v-if="issuing">
          <label>临时凭证<input :value="temporaryPassword" readonly autocomplete="off" spellcheck="false" /></label>
          <p>请先复制临时凭证，确认签发成功后交给已核验的本人。首次登录时须设置新密码</p>
        </template>
        <p v-else>确认后旧密码和所有登录会话立即失效，新凭证的发放渠道待学院确认{{ self ? '。你当前的会话也会退出' : '' }}</p>
        <label class="check"><input v-model="verified" type="checkbox" required />我已人工核验申请人本人，并核对上述账号</label>
        <label>{{ issuing ? '签发原因' : '重置原因' }}<textarea v-model="reason" rows="2" :maxlength="maxLength.credential_reset.reason" required placeholder="填写办理原因，请勿录入密码或证件号码" /></label>
      </template>
      <template v-else>
        <template v-if="disabling">
          <p>{{ self ? '你当前的会话也将退出。' : '' }}停用将撤销该账号的全部登录会话，角色和历史记录保留</p>
          <p>若其担任主负责人，请到「活动团队」筛选待接管活动，重新指定主负责人。重新启用后，如负责人资格仍有效，可按届时保留的成员身份继续参与活动</p>
        </template>
        <p v-else>{{ account.credential_pending ? '该账号仍待发放登录凭证，启用后暂不可登录' : '启用后需重新登录，原来的会话继续失效' }}</p>
        <label v-if="needsVerification" class="check"><input v-model="verified" type="checkbox" required />已核实该学生仍在学院核定试点范围内</label>
        <label>办理原因<textarea v-model="reason" required rows="2" :maxlength="account.student_id ? maxLength.student_patch.reason : maxLength.account_status_patch.reason" /></label>
      </template>
      <div class="page-actions">
        <button class="primary" :disabled="!ready">{{ busy ? '正在办理…' : confirmLabel }}</button>
        <DiscardFormButton :dirty="!!reason || verified" :disabled="busy || stale" @discard="discard" />
      </div>
    </fieldset>
    <p v-if="error" role="alert">{{ error }}</p>
    <button v-if="stale" type="button" @click="emit('reload')">重新核对账号</button>
  </form>
</template>

<style scoped>
legend { font-weight:600; overflow-wrap:anywhere; }
p { margin:0; }
label { display:grid; gap:8px; }
.check { display:flex; align-items:center; gap:8px; }
textarea { min-width:0; }
</style>
