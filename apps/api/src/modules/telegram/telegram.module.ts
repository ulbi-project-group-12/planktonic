import { Module } from '@nestjs/common';
import { TelegramBotService } from './telegram-bot.service.js';
import { TelegramLinkRepository } from './telegram-link.repository.js';
import { TelegramLinkService } from './telegram-link.service.js';
import { TelegramSettingsController } from './telegram-settings.controller.js';
import { TelegramWebhookController } from './telegram-webhook.controller.js';
import { TelegramWebhookGuard } from './telegram-webhook.guard.js';

/**
 * The Telegram bot: the webhook and the `/start` reply (UL-353), and linking a user's chat with a
 * one-time token (UL-354).
 */
@Module({
  controllers: [TelegramWebhookController, TelegramSettingsController],
  providers: [
    TelegramBotService,
    TelegramWebhookGuard,
    TelegramLinkService,
    TelegramLinkRepository,
  ],
  exports: [TelegramBotService, TelegramLinkService],
})
export class TelegramModule {}
