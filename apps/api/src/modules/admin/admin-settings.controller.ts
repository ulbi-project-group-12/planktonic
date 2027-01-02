import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type RestoreSystemSettingRequest,
  RestoreSystemSettingRequestSchema,
  type SystemSetting,
  type SystemSettingKeyParams,
  SystemSettingKeyParamsSchema,
  SystemSettingSchema,
  type SystemSettingsResponse,
  SystemSettingsResponseSchema,
  type UpdateSystemSettingRequest,
  UpdateSystemSettingRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { type AdminHttpRequest, adminRequestFacts } from './admin-request.js';
import { AdminSettingsService } from './admin-settings.service.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

/** System settings (UL-545, ADR-0007 §5): platform admins in Admin Mode. */
@Controller('admin/settings')
@ApiBearerAuth()
export class AdminSettingsController {
  constructor(private readonly settings: AdminSettingsService) {}

  @Get()
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.read' })
  @ApiOperation({ summary: 'List every system setting', operationId: 'Admin_settings' })
  @ApiZodResponse(200, 'Every key of the settings registry', SystemSettingsResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Two-factor authentication or Admin Mode required', HttpErrorResponse)
  list(): SystemSettingsResponse {
    return { settings: this.settings.list() };
  }

  @Put(':key')
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.write' })
  @ApiOperation({ summary: 'Change a system setting', operationId: 'Admin_updateSetting' })
  @ApiZodResponse(200, 'The setting after the change', SystemSettingSchema)
  @ApiZodResponse(400, 'Invalid value, or a reason is required', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Two-factor authentication or Admin Mode required', HttpErrorResponse)
  @ApiZodResponse(404, 'Unknown setting', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'Set only in the environment, locked by env, or read by nothing yet',
    HttpErrorResponse,
  )
  update(
    @Param({ schema: SystemSettingKeyParamsSchema }) params: SystemSettingKeyParams,
    @Body({ schema: UpdateSystemSettingRequestSchema }) body: UpdateSystemSettingRequest,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<SystemSetting> {
    return this.settings.update(
      { userId: user.id, sessionId, request: adminRequestFacts(request) },
      params.key,
      body.value,
      body.reason,
    );
  }

  @Post('restore')
  @HttpCode(HttpStatus.OK)
  @RequireAccess({ kind: 'platform', permission: 'platform.settings.write' })
  @ApiOperation({
    summary: 'Restore a setting to the value before an audit record',
    operationId: 'Admin_restoreSetting',
  })
  @ApiZodResponse(200, 'The setting after the restore', SystemSettingSchema)
  @ApiZodResponse(400, 'Invalid request, or a reason is required', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Two-factor authentication or Admin Mode required', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'Not a restorable settings record, the key is locked, or the record holds a value of a key read by nothing yet',
    HttpErrorResponse,
  )
  restore(
    @Body({ schema: RestoreSystemSettingRequestSchema }) body: RestoreSystemSettingRequest,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<SystemSetting> {
    return this.settings.restore(
      { userId: user.id, sessionId, request: adminRequestFacts(request) },
      body.auditId,
      body.reason,
    );
  }
}
