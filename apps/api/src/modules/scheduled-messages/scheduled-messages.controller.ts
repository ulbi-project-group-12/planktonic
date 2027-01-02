import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { z } from 'zod';
import {
  ChannelScheduledMessagesParams,
  CreateScheduledMessageBody,
  GetScheduledMessagesQuery,
  GetScheduledMessagesResponse,
  HttpErrorResponse,
  MessageResponse,
  ScheduledMessageParams,
  ScheduledMessageResponse,
  UpdateScheduledMessageBody,
  ValidationErrorResponse,
  RateLimitedResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ScheduledMessagesService } from './scheduled-messages.service.js';

/** HTTP adapter of scheduled messages (UL-201); rules in ScheduledMessagesService. */
@Controller()
@RequireAccess({ kind: 'authenticated' })
export class ScheduledMessagesController {
  constructor(private readonly scheduled: ScheduledMessagesService) {}

  /** `201` with the stored scheduled message, both for a new one and for a retry. */
  @Post('channels/:channelId/scheduled-messages')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @HttpCode(201)
  @ApiZodResponse(201, 'The stored scheduled message, new or retried', ScheduledMessageResponse)
  @ApiZodResponse(
    400,
    'The channel id or the body failed its contract (validation.failed), or sendAt is not in the next year (scheduled_message.send_at_invalid)',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(403, 'Sending to this channel is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'clientMsgId was already used for another message, or too many are pending already',
    HttpErrorResponse,
  )
  create(
    @Param({ schema: ChannelScheduledMessagesParams })
    { channelId }: ChannelScheduledMessagesParams,
    @Body({ schema: CreateScheduledMessageBody }) body: CreateScheduledMessageBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ScheduledMessageResponse> {
    return this.scheduled.create(channelId, user.id, body);
  }

  /** The caller's own unsent scheduled messages, soonest first; `?channelId=` narrows to one. */
  @Get('scheduled-messages')
  @ApiZodResponse(200, "The caller's scheduled messages", GetScheduledMessagesResponse)
  @ApiZodResponse(400, 'The query failed its contract', ValidationErrorResponse)
  async list(
    @Query({ schema: GetScheduledMessagesQuery }) query: GetScheduledMessagesQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<GetScheduledMessagesResponse> {
    return { scheduledMessages: await this.scheduled.list(user.id, query.channelId) };
  }

  /** New text and/or time. Moving a failed one queues it again. */
  @Patch('scheduled-messages/:scheduledMessageId')
  @RateLimit('schedule')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @ApiZodResponse(200, 'The changed scheduled message', ScheduledMessageResponse)
  @ApiZodResponse(
    400,
    'The id or the body failed its contract (validation.failed), or sendAt is not in the next year (scheduled_message.send_at_invalid)',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(404, 'No such scheduled message of the caller', HttpErrorResponse)
  @ApiZodResponse(409, 'It is being sent right now', HttpErrorResponse)
  update(
    @Param({ schema: ScheduledMessageParams }) { scheduledMessageId }: ScheduledMessageParams,
    @Body({ schema: UpdateScheduledMessageBody }) body: UpdateScheduledMessageBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ScheduledMessageResponse> {
    return this.scheduled.update(scheduledMessageId, user.id, body);
  }

  /** Sends it now through the regular send path; answers with the message, like `POST` messages. */
  @Post('scheduled-messages/:scheduledMessageId/send')
  @HttpCode(201)
  @ApiZodResponse(201, 'The message it became', MessageResponse)
  @ApiZodResponse(400, 'The id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Sending to this channel is forbidden now', HttpErrorResponse)
  @ApiZodResponse(404, 'No such scheduled message, or the channel is gone', HttpErrorResponse)
  @ApiZodResponse(409, 'It is being sent right now', HttpErrorResponse)
  sendNow(
    @Param({ schema: ScheduledMessageParams }) { scheduledMessageId }: ScheduledMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MessageResponse> {
    return this.scheduled.sendNow(scheduledMessageId, user.id);
  }

  @Delete('scheduled-messages/:scheduledMessageId')
  @HttpCode(204)
  @ApiResponse({ status: 204, description: 'Scheduled message deleted' })
  @ApiZodResponse(400, 'The id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(404, 'No such scheduled message of the caller', HttpErrorResponse)
  @ApiZodResponse(409, 'It is being sent right now', HttpErrorResponse)
  delete(
    @Param({ schema: ScheduledMessageParams }) { scheduledMessageId }: ScheduledMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.scheduled.delete(scheduledMessageId, user.id);
  }
}
