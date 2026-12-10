import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Bot, BotError, GrammyError, HttpError } from 'grammy';
import type { Update } from 'grammy/types';
import type { Env } from '../../core/config/env.js';
import { productName } from '../../core/mail/product-name.js';
import { botReplies } from './telegram-greeting.js';
import { TelegramLinkService } from './telegram-link.service.js';

/**
 * Upper bound of one Bot API call, in seconds. grammY's default is 500 s; a webhook request waits
 * for its reply, so a stalled api.telegram.org must fail fast instead of piling up requests.
 */
export const TELEGRAM_API_TIMEOUT_SECONDS = 10;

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

  constructor(config: ConfigService<Env, true>, links: TelegramLinkService) {
    const token = config.get('TELEGRAM_BOT_TOKEN', { infer: true });
    if (!token) return;
    const productFromEnv = config.get('PRODUCT_NAME', { infer: true });
    const bot = new Bot(token, { client: { timeoutSeconds: TELEGRAM_API_TIMEOUT_SECONDS } });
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
      const outcome = await links.redeem(linkToken, ctx.chat.id);
      await ctx.reply(
        outcome.kind === 'linked'
          ? replies.linked(outcome.account)
          : outcome.kind === 'taken'
            ? replies.chatTaken
            : outcome.kind === 'already_linked'
              ? replies.alreadyLinked
              : replies.linkInvalid,
      );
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
   * Fetches the bot's profile once. A single bounded `getMe`, never `bot.init()`: that one retries
   * network errors and 5xx without end, which would hold every webhook request of this replica.
   */
  private ensureInitialized(bot: Bot): Promise<void> {
    if (bot.isInited()) return Promise.resolve();
    this.initialization ??= bot.api
      // grammY types the signal with its own AbortSignal shim; Node's global one is what it uses.
      .getMe(
        AbortSignal.timeout(TELEGRAM_API_TIMEOUT_SECONDS * 1000) as unknown as Parameters<
          Bot['api']['getMe']
        >[0],
      )
      .then((me) => {
        bot.botInfo = me;
      })
      .catch((error: unknown) => {
        this.initialization = undefined;
        throw error;
      });
    return this.initialization;
  }
}
