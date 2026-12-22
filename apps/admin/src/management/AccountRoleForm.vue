<script setup lang="ts">
import { beijingInput, offset } from '@hongyan/contracts/calendar';
import { maxLength } from '@hongyan/contracts/fields';
import DiscardFormButton from '@hongyan/ui/DiscardFormButton.vue';
import ActivityDateField from '@hongyan/ui/ActivityDateField.vue';
import { computed, nextTick, ref } from 'vue';
import { ApiError, isCsrfMismatch, createCommand, setAccountRoles, type AccountRoles, type AccountSummary, type RoleReplacement } from '@hongyan/contracts';

const props = defineProps<{ account: AccountSummary; now: number; role: 'organizer' | 'reviewer' | 'tech_admin' }>();
const emit = defineEmits<{ saved: [AccountRoles, string]; reload: []; denied: [id: string]; sessionMismatch: [id: string] }>();
const command = createCommand();
const editing = ref<'grant' | 'remove'>();
const term = ref<'permanent' | 'limited'>('permanent'), end = ref(''), reason = ref('');
const busy = ref(false), stale = ref(false), error = ref('');
const initialTerm = ref(term.value), initialEnd = ref('');
const dirty = computed(() => !!reason.value || term.value !== initialTerm.value || end.value !== initialEnd.value);
const grantButton = ref<HTMLButtonElement>(), removeButton = ref<HTMLButtonElement>();
const roleNames = { organizer: '负责人资格', reviewer: '老师审核员角色', tech_admin: '技术管理员角色' };
const title = computed(() => roleNames[props.role]);
const description = {
  organizer: '负责人资格允许在已分配的活动中工作，活动成员关系单独维护',
  reviewer: '老师审核员可进入审核后台，办理学生授权、审核等业务',
  tech_admin: '技术管理员可管理高权限账号、角色和登录凭证',
};
const grant = computed(() => props.account.roles.find(grant => grant.role === props.role));
const active = computed(() => !!grant.value && (!grant.value.expires_at || Date.parse(grant.value.expires_at) > props.now));

function open(action: 'grant' | 'remove') {
  const expiry = active.value && grant.value?.expires_at;
  editing.value = action;
  term.value = expiry ? 'limited' : 'permanent';
  end.value = beijingInput(expiry);
  initialTerm.value = term.value;
  initialEnd.value = end.value;
  reason.value = '';
  error.value = '';
}
async function discard() {
  const opener = editing.value === 'remove' ? removeButton : grantButton;
  editing.value = undefined;
  await nextTick();
  // WebKit 关闭确认框后需要先确认新挂载的按钮已参与布局。
  if (opener.value?.getClientRects().length) opener.value.focus();
}

async function submit() {
  if (!editing.value || busy.value || stale.value) return;
  const id = props.account.account_id;
  const removing = editing.value === 'remove';
  const body: RoleReplacement = { expected_version: props.account.roles_version,
    reason: reason.value.trim(), roles: props.account.roles.filter(grant => grant.role !== props.role) };
  if (!body.reason) { error.value = '请填写办理原因'; return; }
  if (!removing) {
    const expiry = term.value === 'limited' ? Date.parse(end.value + offset) : undefined;
    if (expiry !== undefined && !(expiry > Date.now())) { error.value = '请选择未来的北京时间'; return; }
    body.roles.push({ role: props.role, ...(expiry !== undefined && { expires_at: new Date(expiry).toISOString() }) });
  }
  busy.value = true;
  error.value = '';
  try {
    const { data } = await setAccountRoles({ path: { id }, body,
      headers: command.headers('set_account_roles', id, body), throwOnError: true });
    command.confirmed();
    editing.value = undefined;
    emit('saved', data.data, props.role === 'organizer' && props.account.student_id
      ? (removing ? '已收回负责人资格，学生身份保留' : '负责人资格已保存，本次操作不会分配活动')
      : title.value + (removing ? '已收回' : '已保存'));
  } catch (failure) {
    if (isCsrfMismatch(failure)) { emit('sessionMismatch', id); return; }
    if (failure instanceof ApiError && [401, 403, 404].includes(failure.status ?? 0)) { emit('denied', id); return; }
    stale.value = failure instanceof ApiError && failure.body?.code === 'version_conflict';
    error.value = stale.value ? '资料或权限已变化，请重新核对后再办理'
      : failure instanceof ApiError && failure.status ? failure.message : '结果未确认，可用相同内容重试';
  } finally { busy.value = false; }
}
</script>

<template>
  <div v-if="!editing" class="page-actions">
    <button ref="grantButton" class="primary" @click="open('grant')">{{ active ? '调整有效期' : '授予' + title }}</button>
    <button v-if="grant" ref="removeButton" @click="open('remove')">收回{{ title }}</button>
  </div>
  <form v-else class="grant-form" @submit.prevent="submit">
    <fieldset class="form-section" :disabled="busy || stale">
      <legend>{{ (editing === 'remove' ? '收回' : '设置') + title }} · {{ account.display_name }}（{{ account.username }}）</legend>
      <p v-if="editing === 'grant'">{{ description[role] }}</p>
      <template v-if="editing === 'grant'">
        <div class="terms"><label><input v-model="term" type="radio" value="permanent" />长期授权</label>
          <label><input v-model="term" type="radio" value="limited" />限期授权</label></div>
        <small v-if="term === 'permanent'">长期授权没有到期日。要设置结束时间，请选择「限期授权」</small>
        <div v-if="term === 'limited'" class="form-field">到期时间（北京时间）<ActivityDateField v-model="end" label="到期时间" with-time /></div>
      </template>
      <p v-else-if="role === 'organizer' && account.student_id">收回后，该账号将失去负责人管理权限，学生身份和历史记录保留</p>
      <p v-else>收回后，此角色的授权将在下一次请求时失效，其他角色和历史记录保留</p>
      <p v-if="editing === 'remove' && role === 'organizer'">若其担任主负责人，请到「活动团队」筛选待接管活动，重新指定主负责人。账号启用并重新获授资格后，可按届时保留的成员身份继续参与活动</p>
      <label>办理原因<textarea v-model="reason" rows="2" :maxlength="maxLength.role_replacement.reason" required /></label>
      <div class="page-actions">
        <button class="primary" :disabled="busy">{{ busy ? '正在办理…' : editing === 'remove' ? (role === 'organizer' ? '确认收回资格' : '确认收回' + title) : '保存' + title }}</button>
        <DiscardFormButton :dirty="dirty" :disabled="busy || stale" @discard="discard" />
      </div>
    </fieldset>
    <p v-if="error" role="alert">{{ error }}</p>
    <button v-if="stale" type="button" @click="emit('reload')">重新核对</button>
  </form>
</template>

<style scoped>
.grant-form legend { font-weight:600; overflow-wrap:anywhere; }
.grant-form label { display:grid; gap:8px; }
.grant-form textarea,.grant-form input[type=datetime-local] { min-width:0; max-width:100%; box-sizing:border-box; }
.terms { display:flex; gap:18px; flex-wrap:wrap; }
.terms label { display:flex; align-items:center; gap:4px; }
</style>
