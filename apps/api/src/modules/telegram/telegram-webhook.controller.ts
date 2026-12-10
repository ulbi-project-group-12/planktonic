import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Update } from 'grammy/types';
import { Public } from '../auth/decorators/public.decorator.js';
import { TelegramBotService } from './telegram-bot.service.js';
import { TelegramUpdateSchema } from './telegram-update.schema.js';
import { TelegramWebhookGuard } from './telegram-webhook.guard.js';

/**
 * Telegram's webhook (UL-353, docs/telegram.md). Public to the user auth guard: Telegram proves
 * itself with the secret header instead, which TelegramWebhookGuard checks first. Always 200 once
 * the secret matches, so Telegram never re-sends an update. Not in the API document: Telegram
 * is its only client.
 */
@ApiExcludeController()
@Controller('telegram')
export class TelegramWebhookController {
  constructor(private readonly telegram: TelegramBotService) {}

  @Post('webhook')
  @Public()
  @UseGuards(TelegramWebhookGuard)
  @HttpCode(200)
  async webhook(@Body({ schema: TelegramUpdateSchema }) update: Update): Promise<void> {
    await this.telegram.handleUpdate(update);
  }
}
