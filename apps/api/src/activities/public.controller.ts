import { parseActivityFilters, publicActivityStatuses, publishedActivityFilter } from './filters.js';
import { Controller, Get, Header, Param, ParseUUIDPipe, Query, Req } from '@nestjs/common';
import { Database } from '../database.js';
import { envelope, invalid, invisible } from '../http.js';
import { optionalStudentId, type SessionRequest } from '../auth/session.guard.js';
import { activityPage } from './list.js';
import type { ActivityPublicationContent } from '@hongyan/contracts/types';
import { questionnaireVersion, registrationInventory } from '../registrations/enrollment.js';
import { registrationView, includeResponse } from '../registrations/registration.js';
import { includeView, project } from './read.js';

function readScope(scope = 'public') {
  if (scope !== 'public' && scope !== 'mine') invalid('scope', '公开查询范围无效');
  return scope;
}

@Controller('activities')
export class PublicController {
  constructor(private db: Database) {}
  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() req: SessionRequest, @Query() q: Record<string, string>) {
    const scope = readScope(q.scope);
    const range = parseActivityFilters(q, false);
    const studentId = optionalStudentId(req.actor);
    const where = publishedActivityFilter(scope, q.status, studentId);
    return envelope(await activityPage(this.db, where, 'public', q, { studentId, range }));
  }
  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  async detail(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('scope') requestedScope?: string,
  ) {
    const scope = readScope(requestedScope);
    const studentId = optionalStudentId(req.actor);
    return this.db.$transaction(async (tx) => {
      const row = await tx.activity.findFirst({
        where: { id, ...(scope === 'mine'
          ? publishedActivityFilter('mine', undefined, studentId)
          : { status: { in: publicActivityStatuses } }) },
        include: {
          members: includeView.members,
          // 只看本人在此活动的答卷。当前版本取消问卷后，旧版答卷仍可回看。
          _count: studentId ? { select: { questionnaire_responses: { where: { student_id: studentId } } } } : false,
        },
      });
      if (!row || row.published_revision === null) invisible();
      const registrations = studentId ? await tx.registration.findMany({
        where: { activity_id: row.id, student_id: studentId },
        include: row._count.questionnaire_responses ? includeResponse : undefined,
      }) : [];
      const revision = await tx.activityRevision.findUnique({
        where: { activity_id_revision: { activity_id: id, revision: row.published_revision } },
      });
      if (!revision) invisible();
      const view = project({ ...row, registrations, revisions: [revision], reviews: [] }, 'public-detail', new Date());
      if (!view) invisible();
      if (row.status === 'archived') return envelope(view);
      const config = revision.content as unknown as ActivityPublicationContent;
      const item_availability = await registrationInventory(tx, id, config);
      return envelope({
        ...view, item_availability, questionnaire_version: questionnaireVersion(config.questions ?? []),
        my_registrations: registrations.map(r => registrationView(r)),
      });
    }, { isolationLevel: 'RepeatableRead' });
  }
}
