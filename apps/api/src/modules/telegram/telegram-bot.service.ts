import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Bot, BotError, GrammyError, HttpError } from 'grammy';
import type { Update } from 'grammy/types';
import type { Env } from '../../core/config/env.js';
import { productName } from '../../core/mail/product-name.js';
import { botReplies } from './telegram-greeting.js';
import { TelegramLinkService } from './telegram-link.service.js';

/**
 * A log-safe description of a failed update: the Bot API method and Telegram's error code and
 * text, never the error message itself. A network error's cause can carry the request URL, and
 * the Bot API puts the token in every URL (`/bot<token>/sendMessage`).
 */
export function describeTelegramError(error: unknown): Record<string, unknown> {
  const cause = error instanceof BotError ? error.error : error;
  if (cause instanceof GrammyError) {
    return {
      kind: 'api',
      method: cause.method,
      errorCode: cause.error_code,
      description: cause.description,
    };
  }
  if (cause instanceof HttpError) return { kind: 'network' };
  return { kind: 'handler', name: cause instanceof Error ? cause.name : typeof cause };
}

/**
 * The Telegram bot (UL-353, docs/telegram.md): grammY in webhook mode. Telegram posts each update
 * to `POST /api/telegram/webhook` on whichever api replica Traefik picks, so nothing about an
 * update is kept in memory between requests, and long polling (`getUpdates`) is never used: two
 * replicas polling one bot would fight over the updates.
 *
 * Without TELEGRAM_BOT_TOKEN there is no bot: `enabled` is false and the webhook answers 404.
 */
@Injectable()
export class TelegramBotService {
  private readonly log = new Logger(TelegramBotService.name);

  /** The grammY bot; tests install an API transformer on `bot.api.config` to fake Telegram. */
  readonly bot: Bot | undefined;

  // Each replica fetches the bot's own profile (`getMe`) once, at its first update rather than at
  // startup, so an unreachable Telegram never stops the api from booting. A failed fetch is
  // forgotten and retried with the next update.
  private initialization: Promise<void> | undefined;

  private readonly productFromEnv: string | undefined;

  constructor(config: ConfigService<Env, true>, links: TelegramLinkService) {
    const productFromEnv = config.get('PRODUCT_NAME', { infer: true });
    this.productFromEnv = productFromEnv;
    const token = config.get('TELEGRAM_BOT_TOKEN', { infer: true });
    if (!token) return;
    const bot = new Bot(token);
    // Private chats only: in a group `/start` belongs to whichever bot it was meant for, and a
    // group's chat id is not a person. `ctx.match` is the start parameter of a
    // `t.me/<bot>?start=<token>` link (UL-354); it is never echoed or logged.
    bot.chatType('private').command('start', async (ctx) => {
      const replies = botReplies(await productName(productFromEnv), ctx.from.language_code);
      const linkToken = ctx.match.trim();
      if (!linkToken) {
        await ctx.reply(replies.greeting);
        return;
      }
      const linked = await links.redeem(linkToken, ctx.chat.id);
      await ctx.reply(linked ? replies.linked : replies.linkInvalid);
    });
    // `/stop` (UL-355): the same confirmation whether or not the chat was linked.
    bot.chatType('private').command('stop', async (ctx) => {
      await links.unlinkChat(ctx.chat.id);
      const replies = botReplies(await productName(productFromEnv), ctx.from.language_code);
      await ctx.reply(replies.unlinked);
    });
    // The user blocked the bot (or deleted the chat): nothing can reach them there any more.
    // Needs `my_chat_member` in the webhook's allowed_updates (docs/telegram.md).
    bot.chatType('private').on('my_chat_member', async (ctx) => {
      if (ctx.myChatMember.new_chat_member.status === 'kicked') await links.unlinkChat(ctx.chat.id);
    });
    this.bot = bot;
  }

  get enabled(): boolean {
    return this.bot !== undefined;
  }

  /**
   * Handles one webhook update and never throws: Telegram re-sends an update for as long as the
   * webhook answers anything but 2xx, so a failed reply is logged (without the token or the
   * message text) and dropped instead of being retried into a loop. Only the update id is logged.
   */
  async handleUpdate(update: Update): Promise<void> {
    const bot = this.bot;
    if (!bot) return;
    try {
      await this.ensureInitialized(bot);
      await bot.handleUpdate(update);
    } catch (error) {
      this.log.warn(
        { updateId: update.update_id, ...describeTelegramError(error) },
        'Telegram update failed',
      );
    }
  }

  /**
   * The bot's @username for `t.me` links, from the profile fetched once per replica. Throws when
   * the bot is off or Telegram cannot be reached; callers answer 503.
   */
  async username(): Promise<string> {
    const bot = this.bot;
    if (!bot) throw new Error('Telegram bot is not configured');
    await this.ensureInitialized(bot);
    return bot.botInfo.username;
  }

  /**
   * Tells a chat it was unlinked from the settings (UL-355). Best effort and never throws: the
   * link is already gone, and a user who blocked the bot (403) simply does not hear about it.
   */
  async confirmUnlinked(chatId: bigint, locale: string | null): Promise<void> {
    const bot = this.bot;
    if (!bot) return;
    try {
      const replies = botReplies(await productName(this.productFromEnv), locale ?? undefined);
      await bot.api.sendMessage(chatId.toString(), replies.unlinked);
    } catch (error) {
      this.log.warn(describeTelegramError(error), 'Telegram unlink confirmation not sent');
    }
  }

  private ensureInitialized(bot: Bot): Promise<void> {
    if (bot.isInited()) return Promise.resolve();
    this.initialization ??= bot.init().catch((error: unknown) => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }
}
