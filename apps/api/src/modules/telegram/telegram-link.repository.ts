import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export type RedeemResult = { kind: 'linked'; userId: string } | { kind: 'invalid' };

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** Link tokens and the user's chat (UL-354). Tokens are stored as hashes only. */
@Injectable()
export class TelegramLinkRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Stores a new token for the user and drops their earlier ones: one live link per user. */
  async replaceToken(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.telegramLinkToken.deleteMany({ where: { userId } }),
      this.prisma.telegramLinkToken.create({ data: { userId, tokenHash, expiresAt } }),
    ]);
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
   *   token, the second waits on the row lock and then finds nothing, so it gets `invalid`.
   * - An expired token is deleted too, and is `invalid`; so is one of a deactivated user.
   * - A chat linked to another user moves to this one: whoever holds the chat started both links.
   * - A concurrent link of the same chat that wins the unique index makes this one `invalid`,
   *   and its rollback keeps the token.
   */
  async redeem(tokenHash: string, chatId: bigint, now: Date): Promise<RedeemResult> {
    try {
      return await this.prisma.$transaction(async (tx): Promise<RedeemResult> => {
        const [token] = await tx.$queryRaw<{ user_id: string; expires_at: Date }[]>`
          DELETE FROM "telegram_link_tokens" WHERE "token_hash" = ${tokenHash}
          RETURNING "user_id", "expires_at"`;
        if (!token || token.expires_at.getTime() <= now.getTime()) return { kind: 'invalid' };
        const user = await tx.user.findUnique({
          where: { id: token.user_id },
          select: { deactivatedAt: true },
        });
        if (!user || user.deactivatedAt) return { kind: 'invalid' };
        await tx.user.updateMany({
          where: { telegramChatId: chatId, id: { not: token.user_id } },
          data: { telegramChatId: null, telegramLinkedAt: null },
        });
        await tx.user.update({
          where: { id: token.user_id },
          data: { telegramChatId: chatId, telegramLinkedAt: now },
        });
        return { kind: 'linked', userId: token.user_id };
      });
    } catch (error) {
      if (isUniqueViolation(error)) return { kind: 'invalid' };
      throw error;
    }
  }

  /**
   * Unlinks whichever user this chat belongs to (`/stop`, or the user blocked the bot). Nothing to
   * unlink is not an error. Returns whether a link was removed.
   */
  async unlinkChat(chatId: bigint): Promise<boolean> {
    const { count } = await this.prisma.user.updateMany({
      where: { telegramChatId: chatId },
      data: { telegramChatId: null, telegramLinkedAt: null },
    });
    return count > 0;
  }

  /**
   * Unlinks the user's chat (the settings' Unlink button) and returns the chat that was linked,
   * with the user's language, so the bot can confirm there; null when nothing was linked. The
   * update matches the chat it read, so a concurrent relink is never undone by mistake.
   */
  async unlinkUser(userId: string): Promise<{ chatId: bigint; locale: string | null } | null> {
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { telegramChatId: true, locale: true },
      });
      if (!user?.telegramChatId) return null;
      const { count } = await tx.user.updateMany({
        where: { id: userId, telegramChatId: user.telegramChatId },
        data: { telegramChatId: null, telegramLinkedAt: null },
      });
      return count > 0 ? { chatId: user.telegramChatId, locale: user.locale } : null;
    });
  }
}
