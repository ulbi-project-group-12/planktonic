import { Body, Controller, HttpCode, Logger, Post, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { TelegramBotService } from './telegram-bot.service.js';
import { TelegramUpdateSchema } from './telegram-update.schema.js';
import { TelegramWebhookGuard } from './telegram-webhook.guard.js';

/**
 * Telegram's webhook (UL-353, docs/telegram.md). Public to the user auth guard: Telegram proves
 * itself with the secret header instead, which TelegramWebhookGuard checks before validation and
 * the bot (Express has parsed the JSON body by then, within its default size limit). Once the
 * secret matches the answer is always 200, an update that is not one included: Telegram re-sends
 * anything else for as long as it keeps failing. Not in the API document: Telegram is its only
 * client.
 */
@ApiExcludeController()
@Controller('telegram')
export class TelegramWebhookController {
  private readonly log = new Logger(TelegramWebhookController.name);

  constructor(private readonly telegram: TelegramBotService) {}

  @Post('webhook')
  @Public()
  @UseGuards(TelegramWebhookGuard)
  @HttpCode(200)
  async webhook(@Body() body: unknown): Promise<void> {
    // Checked here rather than by the pipe, whose 400 Telegram would retry without end.
    const parsed = TelegramUpdateSchema.safeParse(body);
    if (!parsed.success) {
      this.log.warn('Telegram webhook body is not an update; dropped');
      return;
    }
    await this.telegram.handleUpdate(parsed.data);
  }
}
