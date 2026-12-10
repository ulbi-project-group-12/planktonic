import { Module } from '@nestjs/common';
import { TelegramBotService } from './telegram-bot.service.js';
import { TelegramWebhookController } from './telegram-webhook.controller.js';
import { TelegramWebhookGuard } from './telegram-webhook.guard.js';

/** The Telegram bot (UL-353): the webhook and the `/start` reply. Linking arrives in UL-354. */
@Module({
  controllers: [TelegramWebhookController],
  providers: [TelegramBotService, TelegramWebhookGuard],
  exports: [TelegramBotService],
})
export class TelegramModule {}
