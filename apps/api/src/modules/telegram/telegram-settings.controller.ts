import { Controller, Delete, Get, HttpCode, Logger, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type TelegramLinkStartResponse,
  TelegramLinkStartResponseSchema,
  type TelegramLinkStatus,
  TelegramLinkStatusSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { apiError } from '../../core/errors/api-error.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { describeTelegramError, TelegramBotService } from './telegram-bot.service.js';
import { TelegramLinkService } from './telegram-link.service.js';

const UNAUTHORIZED = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** The settings side of Telegram linking (UL-354): the status and a one-time `t.me` link. */
@Controller('users/me/telegram')
@ApiBearerAuth()
export class TelegramSettingsController {
  private readonly log = new Logger(TelegramSettingsController.name);

  constructor(
    private readonly bot: TelegramBotService,
    private readonly links: TelegramLinkService,
  ) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Whether the current user linked Telegram',
    operationId: 'Telegram_status',
  })
  @ApiZodResponse(200, 'Link status', TelegramLinkStatusSchema)
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  async status(@CurrentUser() user: AuthenticatedUser): Promise<TelegramLinkStatus> {
    const linkedAt = await this.links.linkedAt(user.id);
    return {
      available: this.bot.enabled,
      linked: linkedAt !== null,
      linkedAt: linkedAt?.toISOString() ?? null,
    };
  }

  /**
   * A fresh `https://t.me/<bot>?start=<token>` for the current user; it replaces their earlier
   * one, works once and for ten minutes. 503 `telegram.unavailable` when the server runs no bot
   * or cannot reach Telegram to learn the bot's username.
   */
  @Post('link')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Create a one-time Telegram link address',
    operationId: 'Telegram_startLink',
  })
  @ApiZodResponse(200, 'The t.me address to open', TelegramLinkStartResponseSchema)
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  @ApiZodResponse(503, 'No Telegram bot on this server', HttpErrorResponse)
  async startLink(@CurrentUser() user: AuthenticatedUser): Promise<TelegramLinkStartResponse> {
    if (!this.bot.enabled) throw apiError(503, 'telegram.unavailable');
    let username: string;
    try {
      username = await this.bot.username();
    } catch (error) {
      this.log.warn(describeTelegramError(error), 'Telegram bot profile unavailable');
      throw apiError(503, 'telegram.unavailable');
    }
    const { token, expiresAt } = await this.links.issue(user.id);
    const url = new URL(`https://t.me/${encodeURIComponent(username)}`);
    url.searchParams.set('start', token);
    return { url: url.toString(), expiresAt: expiresAt.toISOString() };
  }

  /**
   * Unlinks Telegram (UL-355). Idempotent: 204 whether or not a chat was linked. The bot then
   * confirms in that chat, in the background and best effort, so a slow or blocked Telegram never
   * delays or fails the answer.
   */
  @Delete()
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Unlink Telegram', operationId: 'Telegram_unlink' })
  @ApiNoContentResponse({ description: 'Unlinked, or nothing was linked' })
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  async unlink(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    const unlinked = await this.links.unlinkUser(user.id);
    if (unlinked) void this.bot.confirmUnlinked(unlinked.chatId, unlinked.locale);
  }
}
