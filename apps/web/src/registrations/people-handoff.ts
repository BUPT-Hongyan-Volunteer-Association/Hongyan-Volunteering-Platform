import type { InjectionKey } from 'vue';

export type PeoplePurpose = 'notice' | 'attendance';
export type Participant = { student_id: string; student_no: string; student_name: string; has_active_registration: boolean };
export type PeopleSelection = { people: Participant[]; removed: number };
export const peopleHandoff: InjectionKey<{
  open: (purpose: PeoplePurpose, selection: PeopleSelection) => Promise<void>;
  take: (purpose: PeoplePurpose) => PeopleSelection | undefined;
}> = Symbol('activity-people');
