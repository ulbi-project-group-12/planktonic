import { Module } from '@nestjs/common';
import { TelegramLinkRepository } from './telegram-link.repository.js';
import { TelegramLinkService } from './telegram-link.service.js';
import { TelegramSender } from './telegram-sender.js';

/**
 * The worker's side of the bot (UL-356): sending, without the webhook. Of linking only the end of a
 * link, when a send finds that the person blocked the bot (UL-357).
 */
@Module({
  providers: [TelegramSender, TelegramLinkService, TelegramLinkRepository],
  exports: [TelegramSender, TelegramLinkService],
})
export class TelegramWorkerModule {}
