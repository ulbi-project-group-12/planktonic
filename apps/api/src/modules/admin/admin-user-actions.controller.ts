import { Body, Controller, Header, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type AdminSignOutUserResponse,
  AdminSignOutUserResponseSchema,
  type AdminUserActionRequest,
  AdminUserActionRequestSchema,
  type AdminUserDetailsResponse,
  AdminUserDetailsResponseSchema,
  type AdminUserParams,
  AdminUserParamsSchema,
  HttpErrorResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { type AdminHttpRequest, adminRequestFacts } from './admin-request.js';
import { AdminUserActionsService } from './admin-user-actions.service.js';

const unauthorizedResponse = HttpErrorResponse.pick({
  statusCode: true,
  code: true,
  message: true,
});

type CallerRequest = AdminHttpRequest & { method?: string; originalUrl?: string };

const INVALID = 'Invalid user id or reason';
const FORBIDDEN =
  'The user is a platform admin, two-factor authentication is not enabled or Admin Mode is not open';
const NOT_FOUND = 'No such user, or the caller is not a platform admin';

function callerOf(admin: AuthenticatedUser, sessionId: string, request: CallerRequest) {
  return {
    userId: admin.id,
    sessionId,
    request: adminRequestFacts(request),
    route: { method: request.method, originalUrl: request.originalUrl },
  };
}

/** What a platform admin does to an account (UL-565): in Admin Mode, always with a reason. */
@Controller('admin/users/:userId')
@ApiBearerAuth()
export class AdminUserActionsController {
  constructor(private readonly actions: AdminUserActionsService) {}

  @Post('ban')
  @HttpCode(HttpStatus.OK)
  @RequireAccess({ kind: 'platform', permission: 'platform.users.manage' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Ban a user (journaled)',
    description:
      'Closes the account: every session ends, sockets close on all replicas, sign-in answers `auth.account_blocked`. Memberships and roles stay. The user gets a letter with the reason. Banning a banned user changes nothing.',
    operationId: 'Admin_banUser',
  })
  @ApiZodResponse(200, "The user's card after the ban", AdminUserDetailsResponseSchema)
  @ApiZodResponse(400, INVALID, ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, FORBIDDEN, HttpErrorResponse)
  @ApiZodResponse(404, NOT_FOUND, HttpErrorResponse)
  ban(
    @Param({ schema: AdminUserParamsSchema }) { userId }: AdminUserParams,
    @Body({ schema: AdminUserActionRequestSchema }) { reason }: AdminUserActionRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<AdminUserDetailsResponse> {
    return this.actions.ban(userId, reason, callerOf(admin, sessionId, request));
  }

  @Post('unban')
  @HttpCode(HttpStatus.OK)
  @RequireAccess({ kind: 'platform', permission: 'platform.users.manage' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Unban a user (journaled)',
    description:
      'The user can sign in again, with the memberships and roles from before; ended sessions stay ended. The user gets a letter. Unbanning an active user changes nothing.',
    operationId: 'Admin_unbanUser',
  })
  @ApiZodResponse(200, "The user's card after the unban", AdminUserDetailsResponseSchema)
  @ApiZodResponse(400, INVALID, ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, FORBIDDEN, HttpErrorResponse)
  @ApiZodResponse(404, NOT_FOUND, HttpErrorResponse)
  unban(
    @Param({ schema: AdminUserParamsSchema }) { userId }: AdminUserParams,
    @Body({ schema: AdminUserActionRequestSchema }) { reason }: AdminUserActionRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<AdminUserDetailsResponse> {
    return this.actions.unban(userId, reason, callerOf(admin, sessionId, request));
  }

  @Post('sign-out')
  @HttpCode(HttpStatus.OK)
  @RequireAccess({ kind: 'platform', permission: 'platform.users.manage' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Sign a user out on every device (journaled)',
    description: 'Ends every session of the user. The account stays active and can sign in again.',
    operationId: 'Admin_signOutUser',
  })
  @ApiZodResponse(200, 'How many sessions ended', AdminSignOutUserResponseSchema)
  @ApiZodResponse(400, INVALID, ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, FORBIDDEN, HttpErrorResponse)
  @ApiZodResponse(404, NOT_FOUND, HttpErrorResponse)
  signOut(
    @Param({ schema: AdminUserParamsSchema }) { userId }: AdminUserParams,
    @Body({ schema: AdminUserActionRequestSchema }) { reason }: AdminUserActionRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<AdminSignOutUserResponse> {
    return this.actions.signOut(userId, reason, callerOf(admin, sessionId, request));
  }
}
