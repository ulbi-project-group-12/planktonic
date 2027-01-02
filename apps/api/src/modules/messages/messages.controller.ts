import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  ChannelMessageParams,
  ChannelMessagesParams,
  CreateMessageBody,
  ForwardMessageBody,
  GetMessagesQuery,
  GetMessagesResponse,
  HttpErrorResponse,
  MessageResponse,
  RateLimitedResponse,
  UpdateMessageBody,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { MessagesService } from './messages.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in MessagesService. */
@Controller('channels/:channelId/messages')
@RequireAccess({ kind: 'authenticated' })
export class MessagesController {
  constructor(private readonly messagesService: MessagesService) {}

  /** `201` with the stored message both for a new message and for a retry (UL-126). */
  @Post()
  @HttpCode(201)
  @ApiZodResponse(201, 'The stored message, new or retried', MessageResponse)
  @ApiZodResponse(
    400,
    'The channel id or the body failed its contract, or a file cannot be attached (`message.attachment_invalid`)',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(403, 'Sending to this channel is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  @ApiZodResponse(409, 'clientMsgId was already used for another message', HttpErrorResponse)
  @ApiZodResponse(
    429,
    'Over the per-user send limit; `Retry-After` and `retryAfterMs` say when to retry',
    RateLimitedResponse,
  )
  async create(
    @Param({ schema: ChannelMessagesParams }) { channelId }: ChannelMessagesParams,
    @Body({ schema: CreateMessageBody }) body: CreateMessageBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MessageResponse> {
    const { message } = await this.messagesService.create(
      channelId,
      user.id,
      body.clientMsgId,
      body.body,
      undefined,
      body.attachmentIds,
    );
    return message;
  }

  /**
   * Forwards one message of this channel into another channel or conversation of the workspace
   * (UL-200). `201` with the new copy, also for a retry with the same `clientMsgId`.
   */
  @Post(':messageId/forward')
  @HttpCode(201)
  @ApiZodResponse(201, 'The forwarded copy in the target channel, new or retried', MessageResponse)
  @ApiZodResponse(400, 'The ids or the body failed their contract', ValidationErrorResponse)
  @ApiZodResponse(
    403,
    'Sending to the target is forbidden, or the message may not go there',
    HttpErrorResponse,
  )
  @ApiZodResponse(404, 'No such channel or message', HttpErrorResponse)
  @ApiZodResponse(409, 'clientMsgId was already used for another message', HttpErrorResponse)
  async forward(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @Body({ schema: ForwardMessageBody }) body: ForwardMessageBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MessageResponse> {
    const { message } = await this.messagesService.forward(channelId, messageId, user.id, body);
    return message;
  }

  /**
   * `?afterSeq=` / `?beforeSeq=` / `?aroundSeq=` / `?aroundMessageId=` / `?limit=` (optional strings
   * on the wire; see `GetMessagesQuery`).
   */
  @Get()
  @ApiZodResponse(200, 'One page of the channel, oldest first', GetMessagesResponse)
  @ApiZodResponse(400, 'The channel id or the query failed its contract', ValidationErrorResponse)
  @ApiZodResponse(
    404,
    'No such channel, or no such message in it (aroundMessageId)',
    HttpErrorResponse,
  )
  list(
    @Param({ schema: ChannelMessagesParams }) { channelId }: ChannelMessagesParams,
    @Query({ schema: GetMessagesQuery }) query: GetMessagesQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<GetMessagesResponse> {
    return this.messagesService.list(channelId, user.id, query);
  }

  /** `PATCH` edits one of the caller's own messages, atomically on its current `version`. */
  @Patch(':messageId')
  @ApiZodResponse(200, 'The updated message with its new version and edit time', MessageResponse)
  @ApiZodResponse(
    400,
    'The channel id, message id or the body failed its contract',
    ValidationErrorResponse,
  )
  @ApiZodResponse(403, 'Editing this message is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel or message', HttpErrorResponse)
  @ApiZodResponse(409, 'The message has been edited by someone else', HttpErrorResponse)
  @ApiZodResponse(
    429,
    'Over the per-user edit limit; `Retry-After` and `retryAfterMs` say when to retry',
    RateLimitedResponse,
  )
  async update(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @Body({ schema: UpdateMessageBody }) body: UpdateMessageBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MessageResponse> {
    return this.messagesService.update(channelId, messageId, user.id, body.body, body.version);
  }

  @Delete(':messageId')
  @RateLimit('message.change')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @ApiZodResponse(200, 'The soft-deleted message tombstone', MessageResponse)
  @ApiZodResponse(400, 'The channel id or message id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Deleting this message is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel or message', HttpErrorResponse)
  async delete(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MessageResponse> {
    return this.messagesService.delete(channelId, messageId, user.id);
  }
}
