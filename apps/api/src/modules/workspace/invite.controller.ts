import { Controller, Get, Header, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  type AcceptInviteOutcome,
  AcceptInviteOutcomeSchema,
  type GetInviteResponse,
  GetInviteResponseSchema,
  HttpErrorResponse,
  InviteGoneResponseSchema,
  type InviteIdParams,
  InviteIdParamsSchema,
  InviteNotFoundResponseSchema,
  ValidationErrorResponse,
  type InviteTokenParams,
  InviteTokenParamsSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { WorkspaceService } from './workspace.service.js';

@Controller('invites')
@ApiBearerAuth()
export class InviteController {
  constructor(private readonly workspaceService: WorkspaceService) {}

  @Get(':token')
  @Header('Cache-Control', 'no-store')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Preview a workspace invitation', operationId: 'Invite_get' })
  @ApiZodResponse(200, 'Invitation details', GetInviteResponseSchema)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Invite not found', InviteNotFoundResponseSchema)
  @ApiZodResponse(410, 'Invite is no longer valid', InviteGoneResponseSchema)
  get(
    @Param({ schema: InviteTokenParamsSchema }) { token }: InviteTokenParams,
  ): Promise<GetInviteResponse> {
    return this.workspaceService.getInvite(token);
  }

  @Post(':inviteId/revoke')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Revoke a workspace invitation', operationId: 'Invite_revoke' })
  @ApiNoContentResponse({ description: 'Invitation revoked' })
  @ApiZodResponse(400, 'Invalid invitation ID', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Invitation revocation forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Invite not found', HttpErrorResponse)
  revoke(
    @Param({ schema: InviteIdParamsSchema }) { inviteId }: InviteIdParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.workspaceService.revokeInvite(inviteId, user.id);
  }

  @Post(':token/accept')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Accept a workspace invitation', operationId: 'Invite_accept' })
  @ApiZodResponse(200, 'Workspace to open', AcceptInviteOutcomeSchema)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Invitation acceptance forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Invite not found', InviteNotFoundResponseSchema)
  @ApiZodResponse(410, 'Invite is no longer valid', InviteGoneResponseSchema)
  accept(
    @Param({ schema: InviteTokenParamsSchema }) { token }: InviteTokenParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AcceptInviteOutcome> {
    return this.workspaceService.acceptInvite(token, user.id);
  }
}
