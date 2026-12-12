import { z } from 'zod';

/**
 * A Telegram link token (UL-354): 32 random bytes in unpadded base64url, 43 characters. Telegram
 * passes a `start` parameter of at most 64 characters from `A-Z a-z 0-9 _ -` to the bot, so the
 * token fits it as it is.
 */
export const TELEGRAM_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** How long a link token works, in seconds: ten minutes, once. */
export const TELEGRAM_LINK_TTL_SECONDS = 600;

/** `GET /api/users/me/telegram`: whether the bot runs here and whether this user linked it. */
export const TelegramLinkStatusSchema = z
  .object({
    available: z.boolean().meta({
      description: 'False when this server has no Telegram bot; linking then answers 503.',
    }),
    linked: z.boolean(),
    linkedAt: z.iso
      .datetime()
      .nullable()
      .meta({ description: 'When the current chat was linked, UTC; null when not linked.' }),
  })
  .meta({ id: 'TelegramLinkStatus' });

export type TelegramLinkStatus = z.infer<typeof TelegramLinkStatusSchema>;

/**
 * `POST /api/users/me/telegram/link`: a one-time `https://t.me/<bot>?start=<token>` address. It
 * replaces any earlier address of this user; opening it in Telegram and pressing Start links the
 * chat. Show it to the user only: it is a credential until it expires.
 */
export const TelegramLinkStartResponseSchema = z
  .object({
    url: z.url({ protocol: /^https$/ }),
    expiresAt: z.iso.datetime().meta({ description: 'When the address stops working, UTC.' }),
  })
  .meta({ id: 'TelegramLinkStartResponse' });

export type TelegramLinkStartResponse = z.infer<typeof TelegramLinkStartResponseSchema>;
