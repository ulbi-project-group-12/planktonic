import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Api, GrammyError, HttpError } from 'grammy';
import type { Env } from '../../core/config/env.js';
import { describeTelegramError, TELEGRAM_API_TIMEOUT_SECONDS } from './telegram-bot.service.js';

/** What is known after one call. `reason` is safe to log: no text, no chat, no token. */
export type TelegramSendOutcome =
  | { kind: 'sent' }
  /** Telegram refused it (4xx), or was never reached: nothing was delivered. */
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
      return { kind: wasNotDelivered(error) ? 'refused' : 'unknown', reason };
    }
  }
}

/**
 * A timeout, a cut connection and an answer that is not JSON are not among them, nor is a 5xx: the Bot
 * API server also gives one to a message it was already sending when it restarted.
 */
function wasNotDelivered(error: unknown): boolean {
  if (error instanceof GrammyError) return error.error_code < 500;
  if (!(error instanceof HttpError)) return false;
  const cause = error.error;
  return cause instanceof Error && 'code' in cause && NEVER_CONNECTED.has(cause.code);
}
