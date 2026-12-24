import { Controller, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  ValidationErrorResponse,
  type WorkspaceMember,
  type WorkspaceMemberParams,
  WorkspaceMemberParamsSchema,
  WorkspaceMemberSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { type ReauthHttpRequest, requestFacts } from '../auth/reauth/reauth.controller.js';
import { WorkspaceOwnershipService } from './workspace-ownership.service.js';

/** The transfer of a workspace to another member (UL-877, ADR-0002 §2). */
@Controller('workspaces')
@ApiBearerAuth()
export class WorkspaceOwnershipController {
  constructor(private readonly ownership: WorkspaceOwnershipService) {}

  // The recent re-authentication is asked for by the service, after the access checks: a caller
  // who may not transfer gets that answer, not a pointless "confirm it is you" step.
  @Post(':slug/members/:userId/ownership')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Transfer the workspace to a member; the former owner becomes an admin',
    operationId: 'Workspace_transferOwnership',
  })
  @ApiZodResponse(200, 'The new owner', WorkspaceMemberSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or user ID', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(
    403,
    'Not the owner, or re-authentication required (auth.reauth_required)',
    HttpErrorResponse,
  )
  @ApiZodResponse(404, 'Workspace or member not found', HttpErrorResponse)
  @ApiZodResponse(409, 'A role changed concurrently', HttpErrorResponse)
  transfer(
    @Param({ schema: WorkspaceMemberParamsSchema }) { slug, userId }: WorkspaceMemberParams,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: ReauthHttpRequest,
  ): Promise<WorkspaceMember> {
    return this.ownership.transfer(slug, userId, {
      userId: user.id,
      sessionId,
      request: requestFacts(request),
    });
  }
}
