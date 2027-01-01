import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Api, GrammyError, HttpError } from 'grammy';
import type { Env } from '../../core/config/env.js';
import { describeTelegramError, TELEGRAM_API_TIMEOUT_SECONDS } from './telegram-bot.service.js';

/** What is known after one call. `reason` is safe to log: no text, no chat, no token. */
export type TelegramSendOutcome =
  | { kind: 'sent' }
  /** Too many messages (429): the bot may send nothing to anybody for `ms`. Nothing was delivered. */
  | { kind: 'paused'; ms: number; reason: string }
  /** The person blocked the bot, or the chat is gone: nothing sent there will ever arrive. */
  | { kind: 'gone'; reason: string }
  /** Telegram does not take this message (400), and would not the next time. */
  | { kind: 'rejected'; reason: string }
  /** Refused for another reason (4xx), or never reached: nothing was delivered. */
  | { kind: 'refused'; reason: string }
  /** No answer that tells: the message may have been delivered. */
  | { kind: 'unknown'; reason: string };

/** The connection was never made, so nothing of the request was sent. */
const NEVER_CONNECTED: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

/** Telegram names the seconds with every 429; this is for one that does not. */
const DEFAULT_PAUSE_SECONDS = 5;
/**
 * The longest pause taken from one answer. The pause outlives a restart, so an absurd `retry_after` would
 * silence the bot for days. If Telegram means it, the next call is refused too and learns the rest.
 */
export const MAX_PAUSE_MS = 60 * 60_000;

/**
 * Sends the worker's messages (UL-356). Only `sendMessage`: the webhook, the commands and linking stay
 * with `TelegramBotService` in the api.
 *
 * Never throws what grammY throws: `GrammyError.payload` holds the text, and the cause of an
 * `HttpError` can hold the URL with the token.
 */
@Injectable()
export class TelegramSender {
  /** Undefined without a bot; tests install a transformer on `api.config` to stand in for Telegram. */
  readonly api: Api | undefined;

  constructor(config: ConfigService<Env, true>) {
    const token = config.get('TELEGRAM_BOT_TOKEN', { infer: true });
    if (token) this.api = new Api(token, { timeoutSeconds: TELEGRAM_API_TIMEOUT_SECONDS });
  }

  get enabled(): boolean {
    return this.api !== undefined;
  }

  /** One call, no retry. The text goes as it is: without `parse_mode` nothing in it is markup. */
  async send(chatId: bigint, text: string): Promise<TelegramSendOutcome> {
    if (this.api === undefined) return { kind: 'refused', reason: 'no bot' };
    try {
      await this.api.sendMessage(chatId.toString(), text, {
        // Otherwise Telegram's servers would open the addresses in it.
        link_preview_options: { is_disabled: true },
      });
      return { kind: 'sent' };
    } catch (error) {
      const reason = JSON.stringify(describeTelegramError(error));
      if (error instanceof GrammyError) return { ...answerOf(error), reason };
      return { kind: wasNeverConnected(error) ? 'refused' : 'unknown', reason };
    }
  }
}

/** Goes by the code. Only 400 needs the text, as Telegram has no code of its own for a missing chat. */
function answerOf({ error_code, description, parameters }: GrammyError) {
  // The Bot API server also gives a 5xx to a message it was already sending when it restarted.
  if (error_code >= 500) return { kind: 'unknown' as const };
  if (error_code === 429) {
    const seconds = parameters.retry_after ?? 0;
    const ms = (seconds > 0 ? seconds : DEFAULT_PAUSE_SECONDS) * 1000;
    return { kind: 'paused' as const, ms: Math.min(ms, MAX_PAUSE_MS) };
  }
  if (error_code === 403) return { kind: 'gone' as const };
  if (error_code !== 400) return { kind: 'refused' as const };
  return { kind: /chat not found/i.test(description) ? ('gone' as const) : ('rejected' as const) };
}

/** Not so a timeout, a cut connection or an answer that is not JSON. */
function wasNeverConnected(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  const cause = error.error;
  return cause instanceof Error && 'code' in cause && NEVER_CONNECTED.has(cause.code);
}
