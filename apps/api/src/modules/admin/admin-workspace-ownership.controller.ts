import { Body, Controller, Header, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type AdminTransferWorkspaceRequest,
  AdminTransferWorkspaceRequestSchema,
  type AdminWorkspaceParams,
  AdminWorkspaceParamsSchema,
  HttpErrorResponse,
  ValidationErrorResponse,
  type WorkspaceMember,
  WorkspaceMemberSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { type CallerRequest, callerOf } from './admin-caller.js';
import { AdminWorkspaceOwnershipService } from './admin-workspace-ownership.service.js';

/** A workspace whose owner is blocked gets another one (UL-1097): in Admin Mode, with a reason. */
@Controller('admin/workspaces/:workspaceId/ownership')
@ApiBearerAuth()
export class AdminWorkspaceOwnershipController {
  constructor(private readonly ownership: AdminWorkspaceOwnershipService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @RequireAccess({ kind: 'platform', permission: 'platform.workspaces.manage' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Hand a workspace of a blocked owner to a member (journaled)',
    description:
      'Only while the account of the present owner is blocked. The former owner becomes an admin of the workspace. Naming the present, active owner changes nothing.',
    operationId: 'Admin_transferWorkspace',
  })
  @ApiZodResponse(200, 'The new owner', WorkspaceMemberSchema)
  @ApiZodResponse(400, 'Invalid workspace id, user id or reason', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(
    403,
    'Two-factor authentication is not enabled or Admin Mode is not open',
    HttpErrorResponse,
  )
  @ApiZodResponse(
    404,
    'No such workspace, the new owner is not an active member of it, or the caller is not a platform admin',
    HttpErrorResponse,
  )
  @ApiZodResponse(
    409,
    'The present owner is not blocked (admin.workspace_owner_active), or the owner changed meanwhile',
    HttpErrorResponse,
  )
  transfer(
    @Param({ schema: AdminWorkspaceParamsSchema }) { workspaceId }: AdminWorkspaceParams,
    @Body({ schema: AdminTransferWorkspaceRequestSchema }) body: AdminTransferWorkspaceRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<WorkspaceMember> {
    return this.ownership.transfer(workspaceId, body, callerOf(admin, sessionId, request));
  }
}
