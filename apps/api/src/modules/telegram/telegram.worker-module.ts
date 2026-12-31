import { Module } from '@nestjs/common';
import { TelegramSender } from './telegram-sender.js';

/** The worker's side of the bot (UL-356): sending only, without the webhook and linking. */
@Module({
  providers: [TelegramSender],
  exports: [TelegramSender],
})
export class TelegramWorkerModule {}
