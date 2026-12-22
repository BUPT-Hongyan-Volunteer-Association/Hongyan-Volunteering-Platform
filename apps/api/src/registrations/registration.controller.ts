import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  type OnModuleDestroy,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Sse,
} from '@nestjs/common';
import type { ActivityPublicationContent, RosterStatusCounts } from '@hongyan/contracts/types';
import { filter, map, merge, ReplaySubject, takeUntil, timer } from 'rxjs';
import { participationPage, pendingRequestId, pendingRequests } from './participation.js';
import { rosterEvents } from './roster-events.js';
import { inventoryFromCounts, registrationInventory, questionnaireVersion, wholeItemId } from './enrollment.js';
import { workspaceScope } from '../activities/read.js';
import { Workflow } from '../workflow.js';
import { validate } from '../validation.js';
import { studentId, type SessionRequest } from '../auth/session.guard.js';
import { Database, readSnapshot } from '../database.js';
import { denied, envelope, invalid, isUuid, invisible, pagination } from '../http.js';
import { createRequestCheck, canWithdraw, reapplicationStatus, canDecide, decideBatch, apply, registrationView, includeResponse, rosterOrderBy, rosterWhere } from './registration.js';

const zeroCounts: RosterStatusCounts = {
  submitted: 0,
  waitlisted: 0,
  accepted: 0,
  rejected: 0,
  withdrawn: 0,
  exited: 0,
};
function statusFilter(status?: string) {
  if (status !== undefined && (typeof status !== 'string' || !Object.hasOwn(zeroCounts, status)))
    invalid('status', '报名状态无效');
  return status as keyof RosterStatusCounts | undefined;
}
@Controller()
export class RegistrationController implements OnModuleDestroy {
  private readonly shutdown = new ReplaySubject<void>(1);
  private readonly changes = rosterEvents();
  constructor(
    private db: Database,
    private workflow: Workflow,
  ) {}

  // 停止服务时主动结束名单流，包括已经进来、还在等待鉴权的请求。
  onModuleDestroy() { this.shutdown.next(); }

  @Post('activities/:id/registrations') submit(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.workflow.run(req, { publishedActivityId: id }, 'apply', (tx, activity) =>
      apply(
        tx,
        activity!,
        studentId(req.actor),
        req.actor.account_id,
        req.receivedAt,
        validate('registration_input', body),
      ),
    );
  }

  @Get('me/participations')
  @Header('Cache-Control', 'private, no-store')
  participations(@Req() req: SessionRequest, @Query() q: Record<string, string>) {
    const student_id = studentId(req.actor);
    if (q.status !== 'unregistered') statusFilter(q.status);
    return this.db.$transaction(
      async tx => envelope(await participationPage(tx, student_id, q)),
      readSnapshot,
    );
  }

  @Get('me/registrations')
  @Header('Cache-Control', 'private, no-store')
  mine(@Req() req: SessionRequest, @Query() q: Record<string, string>) {
    const student_id = studentId(req.actor);
    if (
      q.id !== undefined &&
      !isUuid(q.id)
    )
      invalid('id', '报名编号无效');
    const where = { id: q.id, student_id, status: statusFilter(q.status) };
    const { page, page_size, skip } = pagination(q);
    return this.db.$transaction(
      async (tx) => {
        const total = await tx.registration.count({ where });
        const rows =
          skip < total
            ? await tx.registration.findMany({
                where,
                orderBy: [{ submitted_at: 'desc' }, { id: 'asc' }],
                skip,
                take: page_size,
                include: {
                  ...(q.id && includeResponse),
                  activity: { select: { published_revision: true, status: true } },
                  exit_requests: pendingRequests,
                  _count: { select: { exit_requests: { where: { kind: 'restoration' } } } },
                },
              })
            : [];
        const activities = new Map(rows.map(r => [r.activity_id, r.activity]));
        const versions = [...activities].flatMap(([activity_id, { published_revision }]) =>
          published_revision === null ? [] : [{ activity_id, revision: published_revision }]);
        const now = new Date();
        const approvals = new Map(
          (versions.length
            ? await tx.activityRevision.findMany({
                where: { OR: versions, revision_state: 'approved' },
                select: { activity_id: true, content: true },
              })
            : []
          ).map(r => {
            const content = r.content as unknown as ActivityPublicationContent;
            return [r.activity_id, { content,
              check: createRequestCheck(activities.get(r.activity_id)!.status, content, now) }];
          }),
        );
        return envelope({
          page,
          page_size,
          total,
          items: rows.map(r => {
            const approved = approvals.get(r.activity_id);
            const check = r.exit_requests.length ? undefined : approved?.check;
            const restorationUsed = r._count.exit_requests > 0;
            return { ...registrationView(r), activity_title: approved?.content.title, activity_status: r.activity.status,
              can_withdraw: canWithdraw(r.activity.status, r.status),
              ...(r.status === 'withdrawn' && { reapplication_status: r.reapplication_used ? 'limit_reached' : reapplicationStatus(r.activity.status, approved?.content, r.item_id, now) }),
              can_request_exit: check?.('exit', r.status, r.item_id) ?? false,
              can_request_restoration: !restorationUsed && !!check?.('restoration', r.status, r.item_id),
              restoration_request_used: restorationUsed,
              ...pendingRequestId(r.exit_requests),
            };
          }),
        });
      },
      readSnapshot,
    );
  }

  @Sse('organizer/activities/:id/registration-events')
  async events(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) id: string, @Query('scope') requested?: string) {
    const scope = workspaceScope(req.actor, requested);
    if (!await this.db.activity.count({where: {id, ...scope}})) invisible();
    // Only an invalidation travels over the stream. Reads always reauthorize; reconnects renew the session check.
    return this.changes.pipe(
      filter(changed => changed === '*' || changed === id),
      map(changed => ({data: changed === '*' ? 'connected' : 'changed'})),
      takeUntil(merge(timer(60_000), this.shutdown)),
    );
  }

  @Get('organizer/activities/:id/registrations')
  @Header('Cache-Control', 'private, no-store')
  roster(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: Record<string, string>,
  ) {
    if (q.include_question_versions !== undefined && !['true', 'false'].includes(q.include_question_versions))
      invalid('include_question_versions', '请选择是否读取问卷版本');
    const includeVersions = q.include_question_versions !== 'false';
    const scope = workspaceScope(req.actor, q.scope);
    return this.db.$transaction(
      async (tx) => {
        const activity = await tx.activity.findFirst({
          where: { id, ...scope },
          select: { published_revision: true, status: true },
        });
        if (!activity) invisible();
        const { page, page_size, skip } = pagination(q);
        const status = statusFilter(q.status);
        if (q.q !== undefined && typeof q.q !== 'string') invalid('q', '请输入姓名或学号');
        const answersVisible = req.actor.roles.includes('organizer') && q.scope !== 'all';
        if (!answersVisible && q.answer_filters !== undefined) denied();
        const matching = rosterWhere({ activity_id: id, q: q.q, item_id: q.item_id, answer_filters: q.answer_filters });
        const itemId = q.item_id?.toLowerCase();
        const byItem = q.q?.trim() || q.answer_filters ? undefined : await tx.registration.groupBy({
          by: ['item_id', 'status'], where: { activity_id: id }, _count: true,
        });
        const groups = byItem
          ? byItem.filter(row => !itemId || row.item_id === itemId)
          : await tx.registration.groupBy({ by: ['status'], where: matching, _count: true });
        const counts = { ...zeroCounts };
        for (const group of groups) counts[group.status as keyof RosterStatusCounts] += group._count;
        const total = status
          ? counts[status]
          : Object.values(counts).reduce((sum, count) => sum + count, 0);
        const approved =
          activity.published_revision === null
            ? null
            : await tx.activityRevision.findUnique({
                where: {
                  activity_id_revision: { activity_id: id, revision: activity.published_revision },
                },
                select: { content: true },
              });
        const content = approved?.content as unknown as ActivityPublicationContent | undefined;
        const inventory = byItem
          ? inventoryFromCounts(content, byItem)
          : await registrationInventory(tx, id, content);
        const visiblePools = itemId ? inventory.filter(p => (p.item_id ?? wholeItemId) === itemId) : inventory;
        const where = { ...matching, status };
        // The unique key allows one registration per student in an item, including the whole-activity item.
        const singleItem = !!itemId || (content && content.registration_mode !== 'batch');
        const unique_student_count = singleItem || total < 2
          ? total
          : await tx.student.count({where: {registrations: {some: where}}});
        const currentQuestions = content?.questions ?? [];
        const currentVersion = questionnaireVersion(currentQuestions);
        const schemas = answersVisible && includeVersions ? await tx.$queryRaw<{
          questionnaire_version: string; questions: unknown; submitted_at: Date | null;
        }[]>`
          SELECT v.questionnaire_version, response.questions, v.submitted_at FROM (
            SELECT DISTINCT ON (q.questionnaire_version) q.questionnaire_version, q.id, h.submitted_at
            FROM registration r
            JOIN registration_history h ON h.registration_id = r.id AND h.response_id IS NOT NULL
            JOIN questionnaire_response q ON q.id = h.response_id
            WHERE r.activity_id = ${id}::uuid
            ORDER BY q.questionnaire_version, h.submitted_at DESC
          ) v JOIN questionnaire_response response ON response.id = v.id
          ORDER BY v.submitted_at DESC, v.questionnaire_version` : [];
        const question_versions = schemas.map(s => ({
          questionnaire_version: s.questionnaire_version, questions: s.questions,
          submitted_at: s.submitted_at?.toISOString(), is_current: s.questionnaire_version === currentVersion,
        }));
        if (includeVersions && currentQuestions.length) {
          const i = question_versions.findIndex(s => s.is_current);
          const current = i < 0 ? {
            questionnaire_version: currentVersion, questions: currentQuestions, is_current: true, submitted_at: undefined,
          } : question_versions.splice(i, 1)[0];
          question_versions.unshift(current);
        }
        const rows =
          skip < total
            ? await tx.registration.findMany({
                where,
                skip,
                take: page_size,
                orderBy: rosterOrderBy,
                include: {
                  ...(answersVisible && includeResponse),
                  student: {
                    select: { student_no: true, account: { select: { display_name: true } } },
                  },
                },
              })
            : [];
        return envelope({
          page,
          page_size,
          total,
          status_counts: counts,
          accepted_count: visiblePools.reduce((n, p) => n + p.accepted_count, 0),
          capacity: visiblePools.reduce((n, p) => n + p.capacity, 0),
          item_availability: inventory,
          unique_student_count,
          ...(includeVersions && { question_versions }),
          can_decide: canDecide(activity.status, content),
          items: rows.map((r) => ({
            ...registrationView(r),
            student_name: r.student.account.display_name,
            student_no: r.student.student_no,
          })),
        });
      },
      readSnapshot,
    );
  }

  @Post('organizer/registrations/:id/decision')
  @HttpCode(200)
  decide(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @Query('scope') scope?: string,
  ) {
    return this.workflow.run(
      req,
      { registrationId: id },
      'workspace',
      async (tx, activity, _actor, reauthorize) => {
        const { expected_version, ...decision } = validate('registration_decision', body);
        const result = await decideBatch(tx, activity!, reauthorize, {
          ...decision, items: [{ registration_id: id, expected_version }],
        });
        return result[0];
      },
      scope,
    );
  }

  @Post('organizer/activities/:id/registration-decisions') @HttpCode(200)
  bulk(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) id: string,
       @Body() body: unknown, @Query('scope') scope?: string) {
    return this.workflow.run(req, { publishedActivityId: id }, 'workspace', async (tx, activity, _actor, reauthorize) => {
      const items = await decideBatch(tx, activity!, reauthorize, validate('bulk_registration_decision', body));
      const accepted_count = await tx.registration.count({ where: { activity_id: id, status: 'accepted' } });
      return { items, affected_count: items.length, accepted_count };
    }, scope);
  }
}
