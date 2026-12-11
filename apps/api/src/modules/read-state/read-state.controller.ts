import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  MarkChannelReadParams,
  type MarkChannelReadRequest,
  MarkChannelReadRequestSchema,
  type MarkChannelReadResponse,
  MarkChannelReadResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ReadStateService } from './read-state.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in ReadStateService. */
@Controller('channels/:channelId/read')
@RequireAccess({ kind: 'authenticated' })
@ApiBearerAuth()
export class ReadStateController {
  constructor(private readonly readState: ReadStateService) {}

  /** Monotonic: a `seq` below the stored one changes nothing and still answers `200`. */
  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark a channel read up to a seq', operationId: 'Channel_markRead' })
  @ApiZodResponse(200, 'The stored read state', MarkChannelReadResponseSchema)
  @ApiZodResponse(400, 'The channel id or the seq failed its contract', ValidationErrorResponse)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  markRead(
    @Param({ schema: MarkChannelReadParams }) { channelId }: MarkChannelReadParams,
    @Body({ schema: MarkChannelReadRequestSchema }) { seq }: MarkChannelReadRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MarkChannelReadResponse> {
    return this.readState.markRead(channelId, user.id, seq);
  }
}
