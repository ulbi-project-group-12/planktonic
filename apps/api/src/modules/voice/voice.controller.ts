import { Controller, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  ValidationErrorResponse,
  type VoiceTokenParams,
  VoiceTokenParamsSchema,
  type VoiceTokenResponse,
  VoiceTokenResponseSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { VoiceService } from './voice.service.js';

/** HTTP adapter only (STACK §3.1): the access decision is in VoiceService and AccessService. */
@Controller('workspaces/:slug/channels/:channelId/voice')
@ApiBearerAuth()
export class VoiceController {
  constructor(private readonly voiceService: VoiceService) {}

  @Post('token')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: "Get a join token for the channel's voice room",
    description:
      'A LiveKit token for the room `<env>:ch_<channelId>` only, valid for 10 minutes: connect with it ' +
      'before `expiresAt` and ask for a new one to reconnect later. Issued to whoever may read ' +
      'the channel.',
    operationId: 'Voice_createToken',
  })
  @ApiZodResponse(200, 'Join token', VoiceTokenResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or channel id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(403, 'The channel is archived', HttpErrorResponse)
  @ApiZodResponse(404, 'Channel not found', HttpErrorResponse)
  @ApiZodResponse(503, 'Voice rooms are not configured', HttpErrorResponse)
  createToken(
    @Param({ schema: VoiceTokenParamsSchema }) { slug, channelId }: VoiceTokenParams,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
  ): Promise<VoiceTokenResponse> {
    return this.voiceService.issueToken(slug, channelId, user, sessionId);
  }
}
