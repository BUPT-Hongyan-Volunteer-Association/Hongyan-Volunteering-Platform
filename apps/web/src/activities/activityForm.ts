import { beijingISO, beijingInput, dayMs } from '@hongyan/contracts/calendar';
import { computed, ref, shallowRef } from 'vue';
import type { ActivityInputWritable as ActivityInput, ActivityRevision, WeeklySchedule } from '@hongyan/contracts';
import { activityFields as fields, fieldLabel, fieldValue } from '@hongyan/ui/activityFields';

import { serviceDates } from '@hongyan/contracts/activity';

function formValues(item?: ActivityRevision['content']) {
  const values: Record<string, unknown> = { waitlist_capacity: 0, ...item, ...serviceDates(item?.schedule) };
  return Object.fromEntries(
    fields
      .filter(([key]) => key !== 'contacts')
      .map(([key, , type]) => {
        const v = values[key];
        return [
          key,
          type === 'datetime-local' && v
            ? beijingInput(v)
            : String(v ?? ''),
        ];
      }),
  );
}
function buildPatch(
  v: Record<string, string>, base: Record<string, string>, saved: ActivityRevision['content'] | undefined,
  source: ActivityRevision['content'] | undefined, contacts: string[] | undefined, partial: boolean,
) {
  const result: Record<string, unknown> = {};
  if (contacts) result.contacts = contacts;
  for (const [key, , type] of fields) {
    if (key === 'contacts' || key.startsWith('duration_')) continue;
    const value = String(v[key] ?? '').trim();
    if ((partial && v[key] === base[key]) || (!partial && !value)) continue;
    if (key === 'group_qr_id' && value.startsWith('data:')) result.group_qr_upload = value;
    else if (!value) result[key] = null;
    else if (type === 'datetime-local') result[key] = beijingISO(value);
    else result[key] = type === 'number' ? Number(value) : value;
  }
  const start = v.duration_start_date,
    end = v.duration_end_date;
  const original = source && formValues(source);
  const datesChanged =
    start !== base.duration_start_date || end !== base.duration_end_date;
  if (
    source?.schedule &&
    original &&
    start === original.duration_start_date &&
    end === original.duration_end_date
  )
    result.schedule = source.schedule;
  else if (datesChanged) {
    const schedule = source?.schedule ?? saved?.schedule;
    result.schedule = {
      ...(schedule?.schedule_type === 'weekly' || schedule?.schedule_type === 'custom' ? schedule : { schedule_type: 'date_range' }),
      duration_start_date: start || undefined,
      duration_end_date: end || undefined,
    };
  }
  if (source && original) {
    for (const k of ['registration_opens_at', 'registration_closes_at'] as const)
      if (v[k] === original[k] && source[k] !== saved?.[k]) result[k] = source[k] ?? null;
  }
  const converting =
    saved?.schedule?.schedule_type === 'continuous' &&
    (result.schedule as ActivityInput['schedule'])?.schedule_type === 'date_range';
  if (converting) {
    for (const key of ['registration_opens_at', 'registration_closes_at'] as const)
      if (v[key]) result[key] = beijingISO(v[key]);
    if (v.hours_import_date) result.hours_import_date = v.hours_import_date;
  }
  return result;
}

function recruitmentValues(input?: ActivityRevision['content']) {
  return {
    registration_mode: input?.registration_mode ?? 'whole' as const,
    allow_multiple_roles: input?.allow_multiple_roles ?? false,
    allow_multiple_slots: input?.allow_multiple_slots ?? false,
    registration_items: (input?.registration_items ?? []).map(item => {
      const start = item.starts_at ? beijingInput(item.starts_at) : '';
      const end = item.ends_at ? beijingInput(item.ends_at) : '';
      const allDay = start.endsWith('T00:00') && Date.parse(item.starts_at!) % 60000 === 0 && end.endsWith('T00:00') &&
        Date.parse(item.ends_at!) - Date.parse(item.starts_at!) === dayMs;
      return { id: item.id, role: item.role ?? '', allDay, start, end, originalStart: item.starts_at, originalEnd: item.ends_at,
        capacity: item.capacity, waitlist_capacity: item.waitlist_capacity };
    }),
    questions: (input?.questions ?? []).map(q => ({
      ...q, description: q.description ?? '', options: (q.options ?? []).map(o => ({ ...o })),
    })),
  };
}

export type RecruitmentForm = ReturnType<typeof recruitmentValues>;

type RecruitmentField = keyof RecruitmentForm;
const batchFields = ['registration_mode', 'allow_multiple_roles', 'allow_multiple_slots', 'registration_items'] as const;
const recruitmentFields: RecruitmentField[] = [...batchFields, 'questions'];
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

function changedRecruitmentFields(base: RecruitmentForm, local: RecruitmentForm) {
  return recruitmentFields.filter(key => !equal(base[key], local[key]));
}

function copyRecruitmentField<K extends RecruitmentField>(target: RecruitmentForm, source: RecruitmentForm, key: K) {
  target[key] = source[key];
}

function rebaseRecruitment(base: RecruitmentForm, local: RecruitmentForm, remote: RecruitmentForm) {
  const changedLocal = changedRecruitmentFields(base, local);
  const changedRemote = changedRecruitmentFields(base, remote);
  const merged = { ...remote };
  const conflicts: RecruitmentField[] = [];
  for (const field of changedLocal) {
    if (equal(local[field], remote[field])) continue;
    copyRecruitmentField(merged, local, field);
    if (changedRemote.includes(field)) conflicts.push(field);
  }
  // A mode switch discards settings that only exist for batch signup.
  if (local.registration_mode !== remote.registration_mode &&
    (changedLocal.includes('registration_mode') && changedRemote.some(k => k !== 'questions') ||
     changedRemote.includes('registration_mode') && changedLocal.some(k => k !== 'questions'))) {
    for (const field of batchFields) copyRecruitmentField(merged, local, field);
    return { merged, conflicts: ['registration_mode', ...conflicts.filter(k => k === 'questions')] as RecruitmentField[] };
  }
  return { merged, conflicts };
}

function preciseTime(local: string, original?: string) {
  if (!local) return undefined;
  return original && beijingInput(original) === local ? original : beijingISO(local);
}

function recruitmentPatch(config: RecruitmentForm) {
  return {
    registration_mode: config.registration_mode,
    allow_multiple_roles: config.allow_multiple_roles,
    allow_multiple_slots: config.allow_multiple_slots,
    registration_items: config.registration_mode === 'whole' ? [] : config.registration_items.map(item => {
      const starts_at = item.allDay && item.start ? beijingISO(item.start.slice(0,10) + 'T00:00') : preciseTime(item.start, item.originalStart);
      const ends_at = item.allDay
        ? starts_at && new Date(Date.parse(starts_at) + dayMs).toISOString()
        : preciseTime(item.end, item.originalEnd);
      return { id: item.id, role: item.role.trim() || undefined, starts_at, ends_at,
        capacity: Number(item.capacity), waitlist_capacity: Number(item.waitlist_capacity) };
    }),
    questions: config.questions.map(q => ({ ...q, title: q.title.trim(), description: q.description.trim() || undefined,
      options: q.type === 'text' ? undefined : q.options.map(o => ({ ...o, label: o.label.trim() })) })),
  };
}

export function conflictSummary(key: RecruitmentField, data: RecruitmentForm) {
  const config = recruitmentPatch(data);
  return key === 'registration_mode'
    ? batchFields.map(field => fieldLabel(field) + '　' + fieldValue(field, config[field])).join('\n')
    : fieldValue(key, config[key]);
}

export function useActivityForm() {
  const saved = shallowRef<ActivityRevision['content']>();
  const base = computed(() => formValues(saved.value));
  const form = ref<Record<string, string>>({});
  const contactRows = ref<string[]>(['']);
  const contacts = computed(() => contactRows.value.map(value => value.trim()).filter(Boolean));
  const contactsChanged = computed(() => !equal(contacts.value, saved.value?.contacts ?? []));
  const recruitment = ref(recruitmentValues());
  const savedRecruitment = computed(() => recruitmentValues(saved.value));
  const recruitmentEdits = computed(() => changedRecruitmentFields(savedRecruitment.value, recruitment.value));
  const unresolved = ref<RecruitmentField[]>([]);

  function resolveRecruitment(key: RecruitmentField, useLatest: boolean) {
    if (useLatest) {
      const latest = recruitmentValues(saved.value);
      const keys = key === 'registration_mode' ? batchFields : [key];
      for (const field of keys) copyRecruitmentField(recruitment.value, latest, field);
    }
    unresolved.value = unresolved.value.filter(field => field !== key);
  }

  const restore = ref<ActivityRevision['content']>();
  type Exceptions = Pick<WeeklySchedule, 'excluded_dates' | 'additional_slots'>;
  const exceptionKeys = ['excluded_dates', 'additional_slots'] as const;
  const exceptionEdits = ref<Exceptions>({}), displacedExceptions = ref<Exceptions>({});
  const sameList = (a: unknown, b: unknown) => equal(a ?? [], b ?? []);
  const originalSchedule = computed(() => (restore.value ?? saved.value)?.schedule);
  const weekly = computed(() => originalSchedule.value?.schedule_type === 'weekly' ? { ...originalSchedule.value, ...exceptionEdits.value } : undefined);
  function editExceptions(change: Exceptions) {
    if (originalSchedule.value?.schedule_type !== 'weekly') return;
    Object.assign(exceptionEdits.value, change);
    for (const key of exceptionKeys) {
      if (sameList(exceptionEdits.value[key], originalSchedule.value[key]))
        delete exceptionEdits.value[key];
    }
  }
  function rebaseExceptions(latest: ActivityRevision['content']['schedule']) {
    const previous = saved.value?.schedule;
    const local = weekly.value;
    if (!local || previous?.schedule_type !== 'weekly') return;
    for (const key of exceptionKeys) {
      const remote = latest?.schedule_type === 'weekly' ? latest[key] : undefined;
      if (sameList(local[key], previous[key]) || (latest?.schedule_type === 'weekly' &&
        (sameList(remote, previous[key]) || sameList(local[key], remote)))) continue;
      displacedExceptions.value = { ...displacedExceptions.value, [key]: local[key] ?? [] };
      if (restore.value && latest?.schedule_type === 'weekly')
        exceptionEdits.value = { ...exceptionEdits.value, [key]: remote ?? [] };
      else delete exceptionEdits.value[key];
    }
  }

  function contactValues(item?: ActivityRevision['content']) {
    return item?.contacts?.length ? [...item.contacts] : [''];
  }

  function resetFields(item?: ActivityRevision['content']) {
    exceptionEdits.value = {};
    displacedExceptions.value = {};
    unresolved.value = [];
    contactRows.value = contactValues(item);
    recruitment.value = recruitmentValues(item);
    form.value = formValues(item);
  }

  function restoreVersion(item: ActivityRevision['content']) {
    restore.value = item;
    resetFields(item);
  }

  // 只在主动复核版本时把未保存的字段合到新快照上。换活动、写入成功和失权都清空本地修改。
  function loadDraft(item?: ActivityRevision['content'], preserve = false) {
    if (preserve) {
      const local = Object.entries(form.value).filter(([key, value]) => value !== base.value[key]);
      const { merged, conflicts } = rebaseRecruitment(savedRecruitment.value, recruitment.value, recruitmentValues(item));
      rebaseExceptions(item?.schedule);
      if (!contactsChanged.value) contactRows.value = contactValues(item);
      recruitment.value = merged;
      unresolved.value = [...new Set([...unresolved.value, ...conflicts])];
      form.value = { ...formValues(item), ...Object.fromEntries(local) };
    } else {
      restore.value = undefined;
      resetFields(item);
    }
    saved.value = item;
  }

  function payload(partial: boolean) {
    const patch = buildPatch(form.value, base.value, saved.value, restore.value,
      contactsChanged.value ? contacts.value : undefined, partial);
    if (weekly.value && Object.keys(exceptionEdits.value).length) {
      const schedule = (patch.schedule as WeeklySchedule | undefined) ?? weekly.value;
      patch.schedule = { ...schedule, ...exceptionEdits.value };
    }
    const config = recruitmentPatch(recruitment.value);
    if (!partial || recruitmentEdits.value.includes('registration_mode')) Object.assign(patch, config);
    else for (const field of recruitmentEdits.value) patch[field] = config[field];
    if (recruitment.value.registration_mode === 'batch') {
      delete patch.capacity;
      delete patch.waitlist_capacity;
    }
    return patch;
  }

  const dirty = computed(() => !!restore.value || Object.keys(exceptionEdits.value).length > 0 ||
    contactsChanged.value || recruitmentEdits.value.length > 0 ||
    fields.some(([key]) => form.value[key] !== base.value[key]));

  return {
    form, contactRows, contacts, recruitment, savedRecruitment, unresolved, resolveRecruitment,
    weekly, editExceptions, displacedExceptions, restoreVersion, loadDraft, dirty, payload,
  };
}
