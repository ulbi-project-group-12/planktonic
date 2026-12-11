import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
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
import { AuditLogService } from './audit-log.service.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

/** The admin journal (UL-542, ADR-0007 §6): platform admins in Admin Mode, read only. */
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
}
