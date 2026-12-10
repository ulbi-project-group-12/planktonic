import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import {
  ChannelMessageParams,
  CreateMessageBody,
  GetThreadQuery,
  GetThreadResponse,
  HttpErrorResponse,
  ThreadReplyResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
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
}
