import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export type RedeemResult =
  /** The chat is now linked to this user. */
  | { kind: 'linked'; userId: string; email: string }
  /** Unknown, used, expired or replaced token, or a deactivated user. */
  | { kind: 'invalid' }
  /** The chat belongs to another user: it is never moved silently (link fixation). */
  | { kind: 'taken' }
  /** No such token, but this chat is linked: most likely Telegram re-sent a `/start` that worked. */
  | { kind: 'already_linked' };

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** Link tokens and the user's chat (UL-354). Tokens are stored as hashes only. */
@Injectable()
export class TelegramLinkRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Stores a new token for the user and drops their earlier ones: one live link per user. The
   * user row is locked first, so two concurrent requests cannot both leave a token behind.
   */
  async replaceToken(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      await tx.telegramLinkToken.deleteMany({ where: { userId } });
      await tx.telegramLinkToken.create({ data: { userId, tokenHash, expiresAt } });
    });
  }

  /** When the user's chat was linked; null when it is not, undefined for an unknown user. */
  async linkedAt(userId: string): Promise<Date | null | undefined> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { telegramLinkedAt: true },
    });
    return user ? user.telegramLinkedAt : undefined;
  }

  /**
   * Spends a token and links the chat to its user, in one transaction:
   *
   * - The token row is deleted by the same statement that reads it. Of two `/start` with one
   *   token, the second waits on the row lock and then finds nothing.
   * - An expired token is deleted too, and is `invalid`; so is one of a deactivated user.
   * - A chat linked to another user is `taken` and stays where it is: a `t.me` link can be sent to
   *   anyone, so pressing Start on someone else's link must not move a victim's chat.
   * - Two tokens racing for one chat: the one that loses the unique index is `taken`, and its
   *   rollback keeps its token.
   */
  async redeem(tokenHash: string, chatId: bigint, now: Date): Promise<RedeemResult> {
    try {
      return await this.prisma.$transaction(async (tx): Promise<RedeemResult> => {
        const [token] = await tx.$queryRaw<{ user_id: string; expires_at: Date }[]>`
          DELETE FROM "telegram_link_tokens" WHERE "token_hash" = ${tokenHash}
          RETURNING "user_id", "expires_at"`;
        if (!token) {
          const owner = await tx.user.findUnique({
            where: { telegramChatId: chatId },
            select: { id: true },
          });
          return owner ? { kind: 'already_linked' } : { kind: 'invalid' };
        }
        if (token.expires_at.getTime() <= now.getTime()) return { kind: 'invalid' };
        const user = await tx.user.findUnique({
          where: { id: token.user_id },
          select: { deactivatedAt: true, email: true },
        });
        if (!user || user.deactivatedAt) return { kind: 'invalid' };
        const owner = await tx.user.findUnique({
          where: { telegramChatId: chatId },
          select: { id: true },
        });
        if (owner && owner.id !== token.user_id) return { kind: 'taken' };
        await tx.user.update({
          where: { id: token.user_id },
          data: { telegramChatId: chatId, telegramLinkedAt: now },
        });
        return { kind: 'linked', userId: token.user_id, email: user.email };
      });
    } catch (error) {
      if (isUniqueViolation(error)) return { kind: 'taken' };
      throw error;
    }
  }

  /**
   * Unlinks whichever user this chat belongs to (`/stop`, or the user blocked the bot) and drops
   * that user's pending link tokens, so an open `t.me` link cannot relink right after. Nothing to
   * unlink is not an error. `linkedBefore` (a blocked-bot update's time) keeps a link made after
   * that update: Telegram may deliver it late, after the user unblocked and linked again.
   * Returns whether a link was removed.
   */
  async unlinkChat(chatId: bigint, linkedBefore?: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const unlinked = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "users" SET "telegram_chat_id" = NULL, "telegram_linked_at" = NULL
        WHERE "telegram_chat_id" = ${chatId}
        ${linkedBefore ? Prisma.sql`AND "telegram_linked_at" <= ${linkedBefore}` : Prisma.empty}
        RETURNING "id"`;
      if (unlinked.length === 0) return false;
      await tx.telegramLinkToken.deleteMany({
        where: { userId: { in: unlinked.map(({ id }) => id) } },
      });
      return true;
    });
  }

  /**
   * Unlinks the user's chat (the settings' Unlink button) and drops their pending link tokens.
   * Returns the chat that was linked, with the user's language, so the bot can confirm there;
   * null when nothing was linked. One statement reads the old chat and clears it, so a concurrent
   * relink is either fully before (and unlinked) or fully after (and kept).
   */
  async unlinkUser(userId: string): Promise<{ chatId: bigint; locale: string | null } | null> {
    return this.prisma.$transaction(async (tx) => {
      await tx.telegramLinkToken.deleteMany({ where: { userId } });
      const [old] = await tx.$queryRaw<{ chat_id: bigint; locale: string | null }[]>`
        UPDATE "users" AS u SET "telegram_chat_id" = NULL, "telegram_linked_at" = NULL
        FROM (
          SELECT "id", "telegram_chat_id", "locale" FROM "users"
          WHERE "id" = ${userId}::uuid AND "telegram_chat_id" IS NOT NULL
          FOR UPDATE
        ) AS old
        WHERE u."id" = old."id"
        RETURNING old."telegram_chat_id" AS chat_id, old."locale" AS locale`;
      return old ? { chatId: old.chat_id, locale: old.locale } : null;
    });
  }
}
