import type { Activity, Registration } from '@hongyan/contracts';
import {
  activeRegistrationStatuses, createSelectionCheck, registrationItemLabel, registrationLabels, registrationsBySchedule,
} from '@hongyan/contracts/activity';

export const reapplyLimitText = '重新报名机会已用完';
function priorBlock(status?: Registration['status'], used = false) {
  if (!status) return;
  if (status === 'withdrawn') return used ? reapplyLimitText : undefined;
  return registrationLabels[status];
}

// 详情页与报名表共用当前资格。勾选时只重算哪些项目还能一起提交。
export function signupChoices(activity: Activity, student: boolean) {
  const batch = activity.registration_mode === 'batch';
  const items = activity.registration_items ?? [];
  const mine = student ? registrationsBySchedule(activity.my_registrations ?? [], items) : [];
  const existing = new Map(mine.map(row => [row.item_id, row]));
  const inventory = new Map(activity.item_availability?.map(pool => [pool.item_id, pool]));
  const whole = existing.get(undefined);
  const wholeStatus = student ? whole?.status ?? activity.my_registration_status : undefined;
  const wholeBlock = priorBlock(wholeStatus, whole?.reapplication_used);
  const wholeRemaining = inventory.get(undefined)?.remaining;
  const wholeAvailable = !wholeBlock && wholeRemaining !== 0;
  const held = new Set(mine.filter(row => activeRegistrationStatuses.includes(row.status)).map(row => row.item_id));
  function options(selected?: Set<string>) {
    const included = (id: string) => held.has(id) || selected?.has(id);
    const check = createSelectionCheck(activity, items.filter(item => included(item.id)));
    return new Map(items.map(item => {
      const prior = existing.get(item.id), pool = inventory.get(item.id);
      const reason = priorBlock(prior?.status, prior?.reapplication_used)
        ?? (pool?.remaining === 0 ? '报名已满' : check(included(item.id) ? undefined : item));
      return [item.id, { item, label: pool?.item_label ?? registrationItemLabel(item), remaining: pool?.remaining, reason }];
    }));
  }
  const initial = options();
  const available = batch ? Array.from(initial.values()).some(option => !option.reason) : wholeAvailable;
  const open = student && activity.status === 'published' && activity.registration_phase === 'open';
  return { open, canApply: open && available, batch, mine, existing, wholeStatus, wholeBlock, wholeRemaining, wholeAvailable, initial, options };
}
