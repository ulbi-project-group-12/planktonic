import { Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { ApiNoContentResponse } from '@nestjs/swagger';
import {
  ChannelMessageParams,
  ChannelMessagesParams,
  GetPinsResponse,
  HttpErrorResponse,
  PinResponse,
  ValidationErrorResponse,
  RateLimitedResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { PinsService } from './pins.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in PinsService (UL-248). */
@Controller('channels/:channelId/pins')
@RequireAccess({ kind: 'authenticated' })
export class PinsController {
  constructor(private readonly pinsService: PinsService) {}

  @Get()
  @ApiZodResponse(200, 'Every pin of the channel, the newest pin first', GetPinsResponse)
  @ApiZodResponse(400, 'The channel id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  list(
    @Param({ schema: ChannelMessagesParams }) { channelId }: ChannelMessagesParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<GetPinsResponse> {
    return this.pinsService.list(channelId, user.id);
  }

  /** Idempotent: pinning a pinned message returns the existing pin. */
  @Put(':messageId')
  @RateLimit('message.change')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @ApiZodResponse(200, 'The pin, new or existing', PinResponse)
  @ApiZodResponse(400, 'The channel id or message id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Pinning in this channel is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel, or no such active message in it', HttpErrorResponse)
  @ApiZodResponse(409, 'The channel already holds the most pins it may', HttpErrorResponse)
  pin(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PinResponse> {
    return this.pinsService.pin(channelId, messageId, user.id);
  }

  /** Idempotent: unpinning a message that is not pinned also answers `204`. */
  @Delete(':messageId')
  @RateLimit('message.change')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @HttpCode(204)
  @ApiNoContentResponse({ description: 'The message is not pinned (any more)' })
  @ApiZodResponse(400, 'The channel id or message id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Unpinning in this channel is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  async unpin(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.pinsService.unpin(channelId, messageId, user.id);
  }
}
