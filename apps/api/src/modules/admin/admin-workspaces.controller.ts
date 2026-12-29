import { Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type AdminWorkspaceDetailsResponse,
  AdminWorkspaceDetailsResponseSchema,
  type AdminWorkspaceParams,
  AdminWorkspaceParamsSchema,
  type AdminWorkspacesQuery,
  AdminWorkspacesQuerySchema,
  type AdminWorkspacesResponse,
  AdminWorkspacesResponseSchema,
  HttpErrorResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AdminWorkspacesService } from './admin-workspaces.service.js';
import { type AdminHttpRequest, adminRequestFacts } from './admin-request.js';

const unauthorizedResponse = HttpErrorResponse.pick({
  statusCode: true,
  code: true,
  message: true,
});

const FORBIDDEN = 'Two-factor authentication is not enabled or Admin Mode is not open';
const HIDDEN = 'The caller is not a platform admin';

/** The admin's workspaces (UL-564): platform admins in Admin Mode, read only. */
@Controller('admin/workspaces')
@ApiBearerAuth()
export class AdminWorkspacesController {
  constructor(private readonly workspaces: AdminWorkspacesService) {}

  @Get()
  @RequireAccess({ kind: 'platform', permission: 'platform.workspaces.read' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'List and search workspaces (journaled)',
    operationId: 'Admin_workspaces',
  })
  @ApiZodResponse(200, 'One page of workspaces', AdminWorkspacesResponseSchema)
  @ApiZodResponse(400, 'Invalid search, filter or cursor', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, FORBIDDEN, HttpErrorResponse)
  @ApiZodResponse(404, HIDDEN, HttpErrorResponse)
  list(
    @Query({ schema: AdminWorkspacesQuerySchema }) query: AdminWorkspacesQuery,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<AdminWorkspacesResponse> {
    return this.workspaces.list(query, {
      userId: admin.id,
      sessionId,
      request: adminRequestFacts(request),
    });
  }

  @Get(':workspaceId')
  @RequireAccess({ kind: 'platform', permission: 'platform.workspaces.read' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: "One workspace's card (journaled)", operationId: 'Admin_workspace' })
  @ApiZodResponse(200, "The workspace's card", AdminWorkspaceDetailsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, FORBIDDEN, HttpErrorResponse)
  @ApiZodResponse(404, `No such workspace, or ${HIDDEN.toLowerCase()}`, HttpErrorResponse)
  card(
    @Param({ schema: AdminWorkspaceParamsSchema }) { workspaceId }: AdminWorkspaceParams,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<AdminWorkspaceDetailsResponse> {
    return this.workspaces.card(workspaceId, {
      userId: admin.id,
      sessionId,
      request: adminRequestFacts(request),
    });
  }
}
