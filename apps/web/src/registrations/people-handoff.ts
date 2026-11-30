import type { Registration } from '@hongyan/contracts';
import type { InjectionKey } from 'vue';

export type PeoplePurpose = 'notice' | 'attendance';
export type Participant = { student_id: string; student_no: string; student_name: string; has_active_registration: boolean };
export type PeopleSelection = { from: 'roster' | 'notice'; people: Participant[]; removed: number };
export type RosterFilters = { status: Registration['status'] | ''; search: string; item: string; answers: string; page: number };
export const peopleHandoff: InjectionKey<{
  open: (purpose: PeoplePurpose, studentIds: string[], stillCurrent: () => boolean, filters?: RosterFilters) => Promise<void>;
  restoreFilters: () => RosterFilters | undefined;
  take: (purpose: PeoplePurpose) => PeopleSelection | undefined;
}> = Symbol('activity-people');
