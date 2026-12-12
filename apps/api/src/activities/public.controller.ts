import { setImmediate, setTimeout } from 'node:timers/promises';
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

const maxGroup = 64;

function readScope(scope = 'public') {
  if (scope !== 'public' && scope !== 'mine') invalid('scope', '公开查询范围无效');
  return scope;
}

@Controller('activities')
export class PublicController {
  private readonly pending = new Map<string, {
    students: Set<string>;
    read: ReturnType<PublicController['snapshot']>;
  }>();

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
    const { activity, inventory, participants } = await (scope === 'public' && studentId
      ? this.collect(id.toLowerCase(), studentId)
      : this.snapshot(id, scope, studentId ? [studentId] : []));
    // 逐请求按本人的记录投影。不得将入群信息、答卷或响应编号提供给其他请求。
    const registrations = studentId ? participants.get(studentId) ?? [] : [];
    const view = project({ ...activity, registrations }, 'public-detail', new Date());
    if (!view) invisible();
    return envelope(inventory ? { ...view, ...inventory, my_registrations: registrations.map(registrationView) } : view);
  }

  // 仅合并已逐请求鉴权的公开详情。开始读库前移除本批，后到请求不能复用旧快照。
  private collect(id: string, studentId: string) {
    let batch = this.pending.get(id);
    if (!batch) {
      const students = new Set<string>();
      const read = setImmediate().then(async () => {
        // 普通单人读取不等定时器。只有多人同时打开这一活动时，才给其余请求一小段合并时间。
        if (students.size > 1 && students.size < maxGroup) await setTimeout(2);
        if (this.pending.get(id)?.students === students) this.pending.delete(id);
        return this.snapshot(id, 'public', [...students]);
      });
      batch = { students, read };
      this.pending.set(id, batch);
    }
    batch.students.add(studentId);
    if (batch.students.size === maxGroup) this.pending.delete(id);
    return batch.read;
  }

  private snapshot(id: string, scope: 'public' | 'mine', students: string[]) {
    const where = { activity_id: id, student_id: { in: students } };
    return this.db.$transaction(async (tx) => {
      const row = await tx.activity.findFirst({
        where: { id, ...(scope === 'mine'
          ? publishedActivityFilter('mine', undefined, students[0])
          : { status: { in: publicActivityStatuses } }) },
        include: {
          members: includeView.members,
          // 本批只要有人提交过答卷，就保留历史读取。当前版本可能已经取消问卷。
          _count: students.length ? { select: { questionnaire_responses: { where } } } : false,
        },
      });
      if (!row || row.published_revision === null) invisible();
      const registrations = students.length ? await tx.registration.findMany({
        where, include: row._count.questionnaire_responses ? includeResponse : undefined,
      }) : [];
      const own = new Map<string, typeof registrations>();
      for (const registration of registrations) {
        const list = own.get(registration.student_id);
        if (list) list.push(registration);
        else own.set(registration.student_id, [registration]);
      }
      const revision = await tx.activityRevision.findUnique({
        where: { activity_id_revision: { activity_id: row.id, revision: row.published_revision }, revision_state: 'approved' },
      });
      if (!revision) invisible();
      const config = revision.content as unknown as ActivityPublicationContent;
      const inventory = row.status === 'archived' ? undefined : {
        item_availability: await registrationInventory(tx, id, config),
        questionnaire_version: questionnaireVersion(config.questions ?? []),
      };
      return { activity: { ...row, revisions: [revision], reviews: [] }, inventory, participants: own };
    }, { isolationLevel: 'RepeatableRead' });
  }
}
