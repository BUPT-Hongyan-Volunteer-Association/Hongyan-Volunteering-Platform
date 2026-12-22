import { participantLimit } from '@hongyan/contracts/fields';
import { activeRegistrationStatuses } from '@hongyan/contracts/activity';
import { Controller, Get, Param, ParseUUIDPipe, Query, Req } from '@nestjs/common';
import { workspaceScope } from './read.js';
import { incidentParticipants } from '../hours/incident-data.js';
import { envelope, invalid, isUuid, invisible, pagination } from '../http.js';
import { Database, readSnapshot } from '../database.js';
import type { SessionRequest } from '../auth/session.guard.js';

const studentFields = { id: true, student_no: true, account: { select: { display_name: true } } } as const;

@Controller('organizer/activities/:id')
export class ParticipantsController {
  constructor(private db: Database) {}

  @Get('participants')
  participants(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) activity_id: string,
    @Query() query: Record<string, string>) {
    const scope = workspaceScope(req.actor, 'managed');
    const { page, page_size, skip } = pagination(query);
    const q = query.q?.trim();
    if (query.purpose !== undefined && query.purpose !== 'incident') invalid('purpose', '选人用途无效');
    const selected = typeof query.student_ids === 'string' ? query.student_ids.split(',') : undefined;
    if (query.student_ids !== undefined && (!selected || selected.length > participantLimit ||
      selected.some(id => !isUuid(id))))
      invalid('student_ids', '每次可核对最多 ' + participantLimit + ' 个有效学生编号');
    const population = query.purpose === 'incident' ? incidentParticipants(activity_id) : { registrations: { some: { activity_id } } };
    return this.db.$transaction(async tx => {
      if (!await tx.activity.findFirst({ where: { id: activity_id, ...scope }, select: { id: true } })) invisible();
      const where = {
        ...population, ...(selected && { id: { in: selected } }),
        ...(q && { AND: { OR: [{ student_no: { contains: q } }, { account: { display_name: { contains: q } } }] } }),
      };
      const total = await tx.student.count({ where });
      const students = await tx.student.findMany({
        where, skip, take: page_size, orderBy: { student_no: 'asc' },
        select: { ...studentFields, _count: {
          select: { registrations: { where: { activity_id, status: { in: activeRegistrationStatuses } } } },
        } },
      });
      return envelope({ total, page, page_size, items: students.map(student => ({
        student_id: student.id, student_no: student.student_no, student_name: student.account.display_name,
        has_active_registration: student._count.registrations > 0,
      })) });
    }, readSnapshot);
  }

}
