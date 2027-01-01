import { Injectable } from '@nestjs/common';
import { TELEGRAM_LINK_TOKEN_PATTERN, TELEGRAM_LINK_TTL_SECONDS } from '@app/contracts';
import { TelegramLinkRepository } from './telegram-link.repository.js';
import { generateTelegramLinkToken, hashTelegramLinkToken } from './telegram-link.secrets.js';

/** What `/start <token>` did; `account` is the linked account's email, masked for the chat. */
export type RedeemOutcome =
  { kind: 'linked'; account: string } | { kind: 'invalid' | 'taken' | 'already_linked' };

/**
 * `ann.lee@example.com` → `a***@example.com`: enough for the person to recognise the account the
 * chat now belongs to, without putting the address into a chat.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

export interface IssuedLinkToken {
  token: string;
  expiresAt: Date;
}

/**
 * One-time Telegram link tokens (UL-354). The token itself exists only in the address shown to
 * the user and in the `/start` that comes back; the database keeps its sha256.
 */
@Injectable()
export class TelegramLinkService {
  constructor(private readonly links: TelegramLinkRepository) {}

  async issue(userId: string, now: Date = new Date()): Promise<IssuedLinkToken> {
    const token = generateTelegramLinkToken();
    const expiresAt = new Date(now.getTime() + TELEGRAM_LINK_TTL_SECONDS * 1000);
    await this.links.replaceToken(userId, hashTelegramLinkToken(token), expiresAt);
    return { token, expiresAt };
  }

  /** Links the chat to the token's user; a malformed token never reaches the database. */
  async redeem(token: string, chatId: number, now: Date = new Date()): Promise<RedeemOutcome> {
    if (!TELEGRAM_LINK_TOKEN_PATTERN.test(token)) return { kind: 'invalid' };
    const result = await this.links.redeem(hashTelegramLinkToken(token), BigInt(chatId), now);
    return result.kind === 'linked'
      ? { kind: 'linked', account: maskEmail(result.email) }
      : { kind: result.kind };
  }

  /** When the user linked Telegram, or null. */
  async linkedAt(userId: string): Promise<Date | null> {
    return (await this.links.linkedAt(userId)) ?? null;
  }

  /**
   * `/stop` or a blocked bot: unlinks the chat's user, if any. `linkedBefore` keeps a link made
   * after that moment (a late blocked-bot update, or a send that was refused).
   */
  async unlinkChat(chatId: number | bigint, linkedBefore?: Date): Promise<boolean> {
    return this.links.unlinkChat(BigInt(chatId), linkedBefore);
  }

  /** The settings' Unlink: the chat that was linked and the user's language, or null. */
  async unlinkUser(userId: string): Promise<{ chatId: bigint; locale: string | null } | null> {
    return this.links.unlinkUser(userId);
  }
}
