import { Controller, Delete, Get, HttpCode, Param, Put, Query } from '@nestjs/common';
import { ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  ChannelMessageParams,
  ChannelMessagesParams,
  ChannelSavedMessageIdsResponse,
  HttpErrorResponse,
  ListSavedMessagesQuery,
  ListSavedMessagesResponse,
  ValidationErrorResponse,
  WorkspaceSlugParamsSchema,
  type WorkspaceSlugParams,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { SavedMessagesService } from './saved-messages.service.js';

/** HTTP adapter only (STACK §3.1): personal saved messages (UL-250). */
@Controller()
@RequireAccess({ kind: 'authenticated' })
export class SavedMessagesController {
  constructor(private readonly saved: SavedMessagesService) {}

  @Put('channels/:channelId/messages/:messageId/saved')
  @HttpCode(204)
  @ApiOperation({ summary: 'Save a message for yourself', operationId: 'SavedMessage_save' })
  @ApiNoContentResponse({ description: 'Saved (saving again changes nothing)' })
  @ApiZodResponse(400, 'The channel id or message id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(404, 'No such channel, or no such message in it', HttpErrorResponse)
  async save(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.saved.save(channelId, messageId, user.id);
  }

  @Delete('channels/:channelId/messages/:messageId/saved')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a message from your saved', operationId: 'SavedMessage_remove' })
  @ApiNoContentResponse({ description: 'Not saved any more (also when it was not saved)' })
  @ApiZodResponse(400, 'The channel id or message id failed its contract', ValidationErrorResponse)
  async remove(
    @Param({ schema: ChannelMessageParams }) { channelId, messageId }: ChannelMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.saved.remove(channelId, messageId, user.id);
  }

  @Get('channels/:channelId/saved-messages')
  @ApiOperation({
    summary: 'Which messages of the channel you saved',
    operationId: 'SavedMessage_listInChannel',
  })
  @ApiZodResponse(200, 'Ids of your saved messages in the channel', ChannelSavedMessageIdsResponse)
  @ApiZodResponse(400, 'The channel id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  listInChannel(
    @Param({ schema: ChannelMessagesParams }) { channelId }: ChannelMessagesParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChannelSavedMessageIdsResponse> {
    return this.saved.listIdsInChannel(channelId, user.id);
  }

  @Get('workspaces/:slug/saved-messages')
  @ApiOperation({
    summary: 'Your saved messages in the workspace, newest first',
    operationId: 'SavedMessage_list',
  })
  @ApiZodResponse(200, 'One page of your saved messages', ListSavedMessagesResponse)
  @ApiZodResponse(400, 'Invalid workspace slug or query', ValidationErrorResponse)
  @ApiZodResponse(404, 'No such workspace', HttpErrorResponse)
  list(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Query({ schema: ListSavedMessagesQuery }) query: ListSavedMessagesQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListSavedMessagesResponse> {
    return this.saved.list(slug, user.id, query);
  }
}
