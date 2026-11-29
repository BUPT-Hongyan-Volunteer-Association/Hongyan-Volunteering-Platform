import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { attachment } from '../http.js';
import type { Response } from 'express';
import type { SessionRequest } from '../auth/session.guard.js';
import { ExportService } from './export.service.js';

@Controller()
export class ExportController {
  constructor(private service: ExportService) {}

  @Post('exports')
  @HttpCode(202)
  create(@Req() req: SessionRequest, @Body() body: unknown) {
    return this.service.create(req, body);
  }

  @Get('exports/:id')
  get(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.get(req, id);
  }

  @Get('exports/:id/download')
  @Header('Cache-Control', 'private, no-store')
  async download(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return attachment(res, await this.service.download(req, id));
  }
}
