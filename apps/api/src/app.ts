import { bodyLimits, defaultJsonBytes } from '@hongyan/contracts/validation';
import { apiPath, fileLimit, maxFileBytes } from '@hongyan/contracts/fields';
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import {
  Catch,
  HttpException,
  Logger,
  Module,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NextFunction, Response } from 'express';
import { CsrfController } from './auth/csrf.controller.js';
import { SessionService } from './auth/session.service.js';

import { AccountController } from './auth/account.controller.js';
import { AdminAccountsController, StaffAccountsController } from './auth/admin-accounts.controller.js';
import { SessionGuard, type SessionRequest, StaffGuard } from './auth/session.guard.js';
import { BusinessError } from './http.js';
import { ReviewController } from './activities/review.controller.js';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { GroupImageController } from './activities/group-image.js';
import { HistoricalActivityController } from './activities/historical.controller.js';
import { DraftController } from './activities/draft.controller.js';
import { Workflow } from './workflow.js';
import { Database } from './database.js';
import { PublicController } from './activities/public.controller.js';
import { RecruitmentRequests } from './registrations/requests.controller.js';
import { RegistrationController } from './registrations/registration.controller.js';
import { ParticipantsController } from './activities/participants.controller.js';
import { AdminTeamController, ManagedController } from './activities/managed.controller.js';
import { NoticeController } from './notices/notice.controller.js';
import { NoticeWorker } from './notices/notice.worker.js';
import { EvidenceController } from './hours/evidence.controller.js';
import { HourBatchesController, HourUploadScope } from './hours/batches.controller.js';
import { HourValidationWorker } from './hours/validation-worker.js';
import { HourLedgerController } from './hours/ledger.controller.js';
import { HourCorrectionsController } from './hours/corrections.controller.js';
import { HourIncidentsController } from './hours/incidents.controller.js';
import { HourAppealsController } from './hours/appeals.controller.js';
import { StudentController } from './students/student.controller.js';
import { WorkbookCpu } from './jobs/workbook-cpu.js';
import { ExportController } from './exports/export.controller.js';
import { ExportService } from './exports/export.service.js';
import { ExportWorker } from './exports/export.worker.js';
import { AuditController } from './audit.controller.js';
import { StudentImportService } from './students/import.service.js';
import { TaskOverviewController } from './task-overview.controller.js';
import { TimelineController } from './timeline/timeline.controller.js';

@Catch()
class HttpErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const request_id = randomUUID();
    response.set('Cache-Control', 'no-store');
    if (error instanceof Error && 'type' in error && error.type === 'entity.too.large') {
      error = new BusinessError(413, 'payload_too_large', '提交内容过大，请精简后重试');
    } else if (error instanceof HttpException && error.getStatus() === 413) {
      // 上传超限是文件字段的校验错误。
      const message = '文件不得超过 ' + fileLimit + '（' + maxFileBytes.toLocaleString('en-US') + ' 字节）';
      error = new BusinessError(422, 'validation_error', message, [{ field: 'file', code: 'validation_error', message }]);
    }
    const status = error instanceof HttpException ? error.getStatus() : 500;
    if (error instanceof BusinessError) {
      response.status(status).json({ ...(error.getResponse() as object), request_id });
      return;
    }
    let code = 'internal_error';
    let message = '服务请求失败，请稍后重试';
    if (status >= 500) {
      Logger.error({ request_id, error: error instanceof Error ? error.name : 'UnknownError' });
    } else {
      code = STATUS_CODES[status]?.toLowerCase().replaceAll(' ', '_') ?? 'http_error';
      message = status === 404 ? '接口不存在' : '请求未能处理，请检查请求内容';
    }
    response.status(status).json({ code, message, request_id });
  }
}

@Module({
  controllers: [
    CsrfController,
    AccountController,
    AdminAccountsController,
    StaffAccountsController,
    ManagedController,
    AdminTeamController,
    PublicController,
    DraftController,
    HistoricalActivityController,
    TimelineController,
    TaskOverviewController,
    GroupImageController,
    ReviewController,
    RegistrationController,
    RecruitmentRequests,
    ParticipantsController,
    NoticeController,
    EvidenceController,
    HourBatchesController,
    HourLedgerController,
    HourCorrectionsController,
    HourIncidentsController,
    HourAppealsController,
    StudentController,
    ExportController,
    AuditController,
  ],
  providers: [
    Database,
    WorkbookCpu,
    Workflow,
    SessionService,
    SessionGuard,
    StaffGuard,
    HourUploadScope,
    HourValidationWorker,
    StudentImportService,
    ExportService,
    ExportWorker,
    NoticeWorker,
  ],
})
class AppModule {}

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.use((req: SessionRequest, _res: Response, next: NextFunction) => {
    req.receivedAt = new Date();
    next();
  });
  // 只有契约明确声明的大表单放宽上限，其余请求沿用通用限制。
  for (const { method, pattern, limit } of bodyLimits) {
    const path = new RegExp('^' + pattern + '/?(?:[?]|$)', 'i');
    app.useBodyParser('json', {
      limit,
      type: req => req.method === method && !!req.headers['content-type']?.startsWith('application/json')
        && path.test(req.url ?? ''),
    });
  }
  app.useBodyParser('json', { limit: defaultJsonBytes });
  app.useGlobalGuards(app.get(SessionGuard));
  app.setGlobalPrefix(apiPath.slice(1));
  app.useGlobalFilters(new HttpErrorFilter());
  return app;
}