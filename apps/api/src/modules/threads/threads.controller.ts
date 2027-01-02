import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import {
  ChannelMessageParams,
  CreateMessageBody,
  GetThreadQuery,
  GetThreadResponse,
  HttpErrorResponse,
  RateLimitedResponse,
  ThreadReplyParams,
  ThreadReplyResponse,
  UpdateMessageBody,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ThreadsService } from './threads.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in ThreadsService (UL-242). */
@Controller('channels/:channelId/messages/:messageId/replies')
@RequireAccess({ kind: 'authenticated' })
export class ThreadsController {
  constructor(private readonly threadsService: ThreadsService) {}

  /** `201` with the stored reply both for a new reply and for a retry (as a channel send, UL-126). */
  @Post()
  @HttpCode(201)
  @ApiZodResponse(201, 'The stored reply, new or retried', ThreadReplyResponse)
  @ApiZodResponse(400, 'The ids or the body failed their contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Sending to this channel is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel or root message', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'The target is a reply itself, or clientMsgId was already used for another message',
    HttpErrorResponse,
  )
  async create(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @Body({ schema: CreateMessageBody }) body: CreateMessageBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ThreadReplyResponse> {
    const { reply } = await this.threadsService.reply(
      channelId,
      messageId,
      user.id,
      body.clientMsgId,
      body.body,
    );
    return reply;
  }

  /** `?afterThreadSeq=` / `?limit=` (optional strings on the wire; see `GetThreadQuery`). */
  @Get()
  @ApiZodResponse(200, 'The root and one page of its replies, oldest first', GetThreadResponse)
  @ApiZodResponse(400, 'The ids or the query failed their contract', ValidationErrorResponse)
  @ApiZodResponse(404, 'No such channel or root message', HttpErrorResponse)
  list(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @Query({ schema: GetThreadQuery }) query: GetThreadQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<GetThreadResponse> {
    return this.threadsService.list(channelId, messageId, user.id, query);
  }

  /** `PATCH` edits one of the caller's own replies, atomically on its current `version`. */
  @Patch(':replyId')
  @ApiZodResponse(200, 'The updated reply with its new version and edit time', ThreadReplyResponse)
  @ApiZodResponse(400, 'The ids or the body failed their contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Editing this reply is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel, root or reply', HttpErrorResponse)
  @ApiZodResponse(409, 'The reply has been edited by someone else', HttpErrorResponse)
  @ApiZodResponse(
    429,
    'Over the per-user edit limit; `Retry-After` and `retryAfterMs` say when to retry',
    RateLimitedResponse,
  )
  update(
    @Param({ schema: ThreadReplyParams }) { channelId, messageId, replyId }: ThreadReplyParams,
    @Body({ schema: UpdateMessageBody }) body: UpdateMessageBody,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ThreadReplyResponse> {
    return this.threadsService.update(
      channelId,
      messageId,
      replyId,
      user.id,
      body.body,
      body.version,
    );
  }

  @Delete(':replyId')
  @RateLimit('message.change')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @ApiZodResponse(200, 'The soft-deleted reply tombstone', ThreadReplyResponse)
  @ApiZodResponse(400, 'The ids failed their contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Deleting this reply is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel, root or reply', HttpErrorResponse)
  delete(
    @Param({ schema: ThreadReplyParams }) { channelId, messageId, replyId }: ThreadReplyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ThreadReplyResponse> {
    return this.threadsService.delete(channelId, messageId, replyId, user.id);
  }
}
