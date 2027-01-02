import { Controller, Delete, Param, Put } from '@nestjs/common';
import {
  HttpErrorResponse,
  MessageReactionParams,
  MessageReactionsResponse,
  ValidationErrorResponse,
  RateLimitedResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ReactionsService } from './reactions.service.js';

/**
 * HTTP adapter only (STACK §3.1). The reaction is a resource named by its emoji: `PUT` puts it,
 * `DELETE` takes it back, and repeating either answers `200` with the same summary (no `409`: the
 * client wants the state, and a double click must not look like an error).
 */
@Controller('channels/:channelId/messages/:messageId/reactions')
@RequireAccess({ kind: 'authenticated' })
export class ReactionsController {
  constructor(private readonly reactions: ReactionsService) {}

  @Put(':emoji')
  @RateLimit('message.change')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @ApiZodResponse(200, "The message's reactions after the change", MessageReactionsResponse)
  @ApiZodResponse(400, 'An id or the emoji failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Reacting in this channel is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel or message', HttpErrorResponse)
  add(
    @Param({ schema: MessageReactionParams }) params: MessageReactionParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MessageReactionsResponse> {
    return this.reactions.add(params.channelId, params.messageId, user.id, params.emoji);
  }

  @Delete(':emoji')
  @RateLimit('message.change')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @ApiZodResponse(200, "The message's reactions after the change", MessageReactionsResponse)
  @ApiZodResponse(400, 'An id or the emoji failed its contract', ValidationErrorResponse)
  @ApiZodResponse(403, 'Reacting in this channel is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'No such channel or message', HttpErrorResponse)
  remove(
    @Param({ schema: MessageReactionParams }) params: MessageReactionParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MessageReactionsResponse> {
    return this.reactions.remove(params.channelId, params.messageId, user.id, params.emoji);
  }
}
