import { Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type AdminStatsResponse,
  AdminStatsResponseSchema,
  type AdminUserDetailsResponse,
  AdminUserDetailsResponseSchema,
  type AdminUserParams,
  AdminUserParamsSchema,
  type AdminUsersQuery,
  AdminUsersQuerySchema,
  type AdminUsersResponse,
  AdminUsersResponseSchema,
  HttpErrorResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AdminOverviewService } from './admin-overview.service.js';
import { type AdminHttpRequest, adminRequestFacts } from './admin-request.js';

const unauthorizedResponse = HttpErrorResponse.pick({
  statusCode: true,
  code: true,
  message: true,
});

const FORBIDDEN = 'Two-factor authentication is not enabled or Admin Mode is not open';
const HIDDEN = 'The caller is not a platform admin';

/** The admin overview (UL-564): platform admins in Admin Mode, read only. */
@Controller('admin')
@ApiBearerAuth()
export class AdminOverviewController {
  constructor(private readonly overview: AdminOverviewService) {}

  @Get('stats')
  @RequireAccess({ kind: 'platform', permission: 'platform.users.read' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Platform counters', operationId: 'Admin_stats' })
  @ApiZodResponse(200, 'The counters', AdminStatsResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, FORBIDDEN, HttpErrorResponse)
  @ApiZodResponse(404, HIDDEN, HttpErrorResponse)
  stats(): Promise<AdminStatsResponse> {
    return this.overview.stats();
  }

  @Get('users')
  @RequireAccess({ kind: 'platform', permission: 'platform.users.read' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List and search users (journaled)', operationId: 'Admin_users' })
  @ApiZodResponse(200, 'One page of users', AdminUsersResponseSchema)
  @ApiZodResponse(400, 'Invalid search, filter or page', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, FORBIDDEN, HttpErrorResponse)
  @ApiZodResponse(404, HIDDEN, HttpErrorResponse)
  users(
    @Query({ schema: AdminUsersQuerySchema }) query: AdminUsersQuery,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<AdminUsersResponse> {
    return this.overview.users(query, {
      userId: admin.id,
      sessionId,
      request: adminRequestFacts(request),
    });
  }

  @Get('users/:userId')
  @RequireAccess({ kind: 'platform', permission: 'platform.users.read' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "One user's card (journaled)", operationId: 'Admin_user' })
  @ApiZodResponse(200, "The user's card", AdminUserDetailsResponseSchema)
  @ApiZodResponse(400, 'Invalid user id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, FORBIDDEN, HttpErrorResponse)
  @ApiZodResponse(404, `No such user, or ${HIDDEN.toLowerCase()}`, HttpErrorResponse)
  user(
    @Param({ schema: AdminUserParamsSchema }) { userId }: AdminUserParams,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<AdminUserDetailsResponse> {
    return this.overview.user(userId, {
      userId: admin.id,
      sessionId,
      request: adminRequestFacts(request),
    });
  }
}
