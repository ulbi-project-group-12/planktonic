import { createHash, randomBytes } from 'node:crypto';

/** 32 random bytes, unpadded base64url: the 43 characters TELEGRAM_LINK_TOKEN_PATTERN expects. */
export function generateTelegramLinkToken(): string {
  return randomBytes(32).toString('base64url');
}

/** What the table stores for a token: its sha256, hex. The token has 256 bits; no salt needed. */
export function hashTelegramLinkToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
