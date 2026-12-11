import { Body, Controller, Header, HttpCode, Param, Post } from '@nestjs/common';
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
  type InviteTokenRequest,
  InviteTokenRequestSchema,
  ValidationErrorResponse,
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

  // The token travels in the body of both invite routes, never in the path or query: a path
  // reaches the access log of every proxy in front of the api (Traefik, Cloudflare), and the
  // token alone is the right to join the workspace (UL-477). Preview is a POST for that reason;
  // it changes nothing, so it may be repeated.
  @Post('preview')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Preview a workspace invitation', operationId: 'Invite_preview' })
  @ApiZodResponse(200, 'Invitation details', GetInviteResponseSchema)
  @ApiZodResponse(400, 'Invalid invitation token', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Invite not found', InviteNotFoundResponseSchema)
  @ApiZodResponse(410, 'Invite is no longer valid', InviteGoneResponseSchema)
  preview(
    @Body({ schema: InviteTokenRequestSchema }) { token }: InviteTokenRequest,
  ): Promise<GetInviteResponse> {
    return this.workspaceService.getInvite(token);
  }

  @Post('accept')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Accept a workspace invitation', operationId: 'Invite_accept' })
  @ApiZodResponse(200, 'Workspace to open', AcceptInviteOutcomeSchema)
  @ApiZodResponse(400, 'Invalid invitation token', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Invitation acceptance forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Invite not found', InviteNotFoundResponseSchema)
  @ApiZodResponse(410, 'Invite is no longer valid', InviteGoneResponseSchema)
  accept(
    @Body({ schema: InviteTokenRequestSchema }) { token }: InviteTokenRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AcceptInviteOutcome> {
    return this.workspaceService.acceptInvite(token, user.id);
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
}
