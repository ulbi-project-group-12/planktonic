import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type AuditLogExportRequest,
  AuditLogExportRequestSchema,
  type AuditLogExportResponse,
  AuditLogExportResponseSchema,
  type AuditLogPageResponse,
  AuditLogPageResponseSchema,
  AuditLogQuerySchema,
  type AuditLogQuery,
  HttpErrorResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AuditLogService } from './audit-log.service.js';
import { type AdminHttpRequest, adminRequestFacts } from './admin-request.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

/** The admin journal (UL-542, ADR-0007 §6): platform admins in Admin Mode, read and export. */
@Controller('admin/audit')
@ApiBearerAuth()
export class AuditLogController {
  constructor(private readonly auditLog: AuditLogService) {}

  @Get()
  @RequireAccess({ kind: 'platform', permission: 'platform.audit.read' })
  @ApiOperation({ summary: 'List the audit journal, newest first', operationId: 'Admin_audit' })
  @ApiZodResponse(200, 'One page of the audit journal', AuditLogPageResponseSchema)
  @ApiZodResponse(400, 'Invalid filter or cursor', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(
    403,
    'Two-factor authentication is not enabled or Admin Mode is not open',
    HttpErrorResponse,
  )
  list(
    @Query({ schema: AuditLogQuerySchema }) query: AuditLogQuery,
  ): Promise<AuditLogPageResponse> {
    return this.auditLog.page(query);
  }

  @Post('export')
  @HttpCode(HttpStatus.OK)
  @RequireAccess({ kind: 'platform', permission: 'platform.audit.read' })
  @ApiOperation({
    summary: 'Export the filtered journal as CSV',
    operationId: 'Admin_auditExport',
  })
  @ApiZodResponse(200, 'The filtered journal as CSV (inside JSON)', AuditLogExportResponseSchema)
  @ApiZodResponse(400, 'Invalid filters', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(
    403,
    'Two-factor authentication is not enabled or Admin Mode is not open',
    HttpErrorResponse,
  )
  export(
    @Body({ schema: AuditLogExportRequestSchema }) body: AuditLogExportRequest,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<AuditLogExportResponse> {
    return this.auditLog.export(body, {
      userId: user.id,
      sessionId,
      request: adminRequestFacts(request),
    });
  }
}
