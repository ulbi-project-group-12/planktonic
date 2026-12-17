import { createHash, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../core/config/env.js';

/** The header Telegram sends the `secret_token` of `setWebhook` back in, lowercased by Node. */
export const TELEGRAM_SECRET_HEADER = 'x-telegram-bot-api-secret-token';

// Digests have one length whatever the input, so the comparison takes the same time for a
// header of any length and reveals neither the secret nor its length.
const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

/**
 * Lets a webhook call through only with the right `X-Telegram-Bot-Api-Secret-Token` (UL-353).
 * A guard runs before the pipes and the handler, so a forged call is refused before its update is
 * validated or touches the bot: 404 while the bot is not configured, 401 for a missing or wrong
 * secret.
 */
@Injectable()
export class TelegramWebhookGuard implements CanActivate {
  private readonly secret: Buffer | undefined;

  constructor(config: ConfigService<Env, true>) {
    const secret = config.get('TELEGRAM_WEBHOOK_SECRET', { infer: true });
    // A blank value can still arrive here through ConfigService's process.env fallback.
    this.secret = secret?.trim() ? digest(secret.trim()) : undefined;
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.secret) throw new NotFoundException();
    const header = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string | string[] | undefined> }>().headers[
      TELEGRAM_SECRET_HEADER
    ];
    if (typeof header !== 'string' || !timingSafeEqual(digest(header), this.secret)) {
      throw new UnauthorizedException();
    }
    return true;
  }
}
