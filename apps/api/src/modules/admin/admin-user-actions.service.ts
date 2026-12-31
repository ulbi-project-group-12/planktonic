import { Injectable, Logger } from '@nestjs/common';
import type { AdminSignOutUserResponse, AdminUserDetailsResponse, Locale } from '@app/contracts';
import { AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { MailService } from '../../core/mail/mail.service.js';
import { letterLocale, type MailLocale } from '../../core/mail/mail-locale.js';
import {
  accountBlockedLetter,
  accountUnblockedLetter,
} from '../../core/mail/templates/account-status.js';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { SessionSockets } from '../../core/realtime/session-sockets.js';
import { settingsProductName } from '../../core/settings/settings.product-name.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AiRequestsService } from '../ai/ai-requests.service.js';
import { ImpersonationService } from '../impersonation/impersonation.service.js';
import { VoiceRevocationService } from '../voice/voice-revocation.service.js';
import type { AdminRequestFacts } from './admin-mode.service.js';
import { AdminOverviewRepository } from './admin-overview.repository.js';
import { userCard } from './admin-overview.service.js';
import { AdminUserActionsRepository, type LockedUser } from './admin-user-actions.repository.js';

interface Caller {
  userId: string;
  sessionId: string;
  request: AdminRequestFacts;
}

interface EndedSessions {
  /** How many live sessions of the user this call ended, support sign-ins not counted. */
  count: number;
  /** After the commit: closes the sockets and tells the user about ended support sign-ins. */
  disconnect: () => void;
}

/**
 * A platform admin closes an account, opens it again, or signs its owner out everywhere (UL-565).
 *
 * The ban is `users.deactivated_at`: every access check, sign-in, delivery and worker job already
 * refuses such an account. What is open at that moment ends here: sessions and their sockets on
 * every replica, support sign-ins, calls, running AI requests, started sign-ins. Memberships and
 * roles stay, so an unban gives everything back.
 */
@Injectable()
export class AdminUserActionsService {
  private readonly logger = new Logger(AdminUserActionsService.name);

  constructor(
    private readonly repository: AdminUserActionsRepository,
    private readonly overview: AdminOverviewRepository,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly sockets: SessionSockets,
    private readonly impersonations: ImpersonationService,
    private readonly voice: VoiceRevocationService,
    private readonly ai: AiRequestsService,
    private readonly mail: MailService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Bans the user. A repeat changes and journals nothing, but closes the sockets and stops the AI
   * requests again, in case the first call died right after its commit.
   */
  async ban(userId: string, reason: string, caller: Caller): Promise<AdminUserDetailsResponse> {
    const done = await this.repository.transaction(async (tx) => {
      const user = await this.lockTarget(tx, userId);
      const now = new Date();
      if (user.deactivatedAt) {
        const ids = await this.repository.listRevokedSessionIds(tx, user.id, now);
        return {
          user,
          auditId: null,
          disconnect: () => {
            this.disconnect(ids);
          },
          card: await this.card(tx, user.id, now, caller),
        };
      }
      await this.repository.setDeactivated(tx, user.id, { at: now, reason });
      const { count, disconnect } = await this.endSessions(tx, user.id, now, caller);
      await this.repository.deleteStartedSignIns(tx, user.id);
      await this.cancelRecoveries(tx, user.id, caller);
      const { id: auditId } = await this.record(tx, 'admin.user.ban', user.id, reason, caller, {
        before: { deactivatedAt: null },
        after: { deactivatedAt: now.toISOString() },
        meta: { revokedSessionCount: count, ...this.mailMeta() },
      });
      const card = await this.card(tx, user.id, now, caller);
      // The last locks of the transaction (ADR-0010).
      await this.voice.recordEverywhere(tx, user.id);
      return { user, auditId, disconnect, card };
    });

    done.disconnect();
    await this.ai.cancelAllOf(done.user.id);
    if (done.auditId) {
      this.logger.log(`User banned id=${done.user.id} admin=${caller.userId}`);
      await this.send('account-blocked', done.auditId, done.user, (locale, productName) =>
        accountBlockedLetter(locale, { productName, reason }),
      );
    }
    return done.card;
  }

  /** Lifts the ban. An account that is not banned stays as it is, with nothing journaled. */
  async unban(userId: string, reason: string, caller: Caller): Promise<AdminUserDetailsResponse> {
    const { user, auditId, card } = await this.repository.transaction(async (tx) => {
      const user = await this.lockTarget(tx, userId);
      const now = new Date();
      if (!user.deactivatedAt) {
        return { user, auditId: null, card: await this.card(tx, user.id, now, caller) };
      }
      await this.repository.setDeactivated(tx, user.id, null);
      const { id: auditId } = await this.record(tx, 'admin.user.unban', user.id, reason, caller, {
        before: { deactivatedAt: user.deactivatedAt.toISOString() },
        after: { deactivatedAt: null },
        meta: this.mailMeta(),
      });
      const card = await this.card(tx, user.id, now, caller);
      await this.voice.rotateEverywhere(tx, user.id);
      return { user, auditId, card };
    });

    if (auditId) {
      this.logger.log(`User unbanned id=${user.id} admin=${caller.userId}`);
      await this.send('account-unblocked', auditId, user, (locale, productName) =>
        accountUnblockedLetter(locale, { productName }),
      );
    }
    return card;
  }

  /** Ends every session and call of the user; the account stays open. */
  async signOut(userId: string, reason: string, caller: Caller): Promise<AdminSignOutUserResponse> {
    const { id, count, disconnect } = await this.repository.transaction(async (tx) => {
      const user = await this.lockTarget(tx, userId);
      const ended = await this.endSessions(tx, user.id, new Date(), caller);
      await this.record(tx, 'admin.user.sign_out', user.id, reason, caller, {
        meta: { revokedSessionCount: ended.count },
      });
      // The last locks (ADR-0010). The person may sign in and join again: that call has the next
      // generation, which these revocations leave alone.
      await this.voice.recordEverywhere(tx, user.id);
      await this.voice.rotateEverywhere(tx, user.id);
      return { id: user.id, ...ended };
    });
    disconnect();
    this.logger.log(`User signed out id=${id} admin=${caller.userId} sessions=${String(count)}`);
    return { revokedCount: count };
  }

  /**
   * The user, locked. Another platform admin, and the caller, are out of reach here: the role is
   * revoked first, on the server (ADR-0007 §2). Read under the lock, so of a ban and a grant of the
   * role that race, the second one is refused.
   */
  private async lockTarget(tx: Prisma.TransactionClient, userId: string): Promise<LockedUser> {
    const user = await this.repository.lockUser(tx, userId);
    if (!user) throw apiError(404, 'admin.user_not_found');
    if (user.platformRole !== null) throw apiError(403, 'admin.user_protected');
    return user;
  }

  private async endSessions(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
    { userId: adminId, sessionId, request }: Caller,
  ): Promise<EndedSessions> {
    const announceEnds = await this.impersonations.endAllInto(
      tx,
      userId,
      { kind: 'user', userId: adminId, sessionId },
      request,
    );
    const revoked = await this.repository.revokeSessions(tx, userId, now);
    if (revoked.ids.length > 0) {
      await this.outbox.add(tx, 'user.sessions_revoked', { sessionIds: revoked.ids });
    }
    const ids = await this.repository.listRevokedSessionIds(tx, userId, now);
    return {
      count: revoked.live,
      disconnect: () => {
        this.disconnect(ids);
        announceEnds();
      },
    };
  }

  /** The journal names the admin: the owner cancelled nothing. A queued job of it does nothing. */
  private cancelRecoveries(
    tx: Prisma.TransactionClient,
    userId: string,
    { userId: adminId, sessionId, request }: Caller,
  ): Promise<void> {
    return this.repository.cancelRecoveries(tx, userId, (_tx, row) =>
      this.audit.record(tx, {
        actor: { kind: 'user', userId: adminId, sessionId },
        action: 'two_factor.recovery_cancelled',
        target: { type: 'two_factor_recovery', id: row.id },
        subjectUserId: userId,
        before: { status: row.status },
        after: { status: 'CANCELLED' },
        reason: 'account_banned',
        request,
      }),
    );
  }

  private disconnect(sessionIds: readonly string[]): void {
    for (const id of sessionIds) this.sockets.disconnectSession(id);
  }

  private record(
    tx: Prisma.TransactionClient,
    action: 'admin.user.ban' | 'admin.user.unban' | 'admin.user.sign_out',
    userId: string,
    reason: string,
    { userId: adminId, sessionId, request }: Caller,
    change: { before?: unknown; after?: unknown; meta: Record<string, unknown> },
  ): Promise<{ id: string }> {
    return this.audit.record(tx, {
      actor: { kind: 'user', userId: adminId, sessionId },
      action,
      target: { type: 'user', id: userId },
      subjectUserId: userId,
      reason,
      request,
      ...change,
    });
  }

  /** The card after the change, as `GET /admin/users/:userId` shows it. */
  private async card(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
    { sessionId }: Caller,
  ): Promise<AdminUserDetailsResponse> {
    const found = await this.overview.user(tx, userId, now);
    if (!found) throw apiError(404, 'admin.user_not_found');
    return userCard(found, sessionId);
  }

  /** The journal says when nobody wrote to the user. */
  private mailMeta(): { mailSent?: false } {
    return this.mail.enabled ? {} : { mailSent: false };
  }

  /** After the commit. A letter that fails changes nothing: the account is closed or open already. */
  private async send(
    kind: 'account-blocked' | 'account-unblocked',
    auditId: string,
    { id, email, locale }: LockedUser,
    render: (
      locale: MailLocale,
      productName: string,
    ) => { subject: string; text: string; html: string },
  ): Promise<void> {
    if (!this.mail.enabled) return;
    try {
      // users_locale_check constrains the column, so the string is a Locale.
      const letter = render(
        letterLocale(locale as Locale | null, undefined),
        await settingsProductName(this.settings),
      );
      await this.mail.send(kind, { to: email, ...letter, idempotencyKey: `${kind}/${auditId}` });
    } catch (error) {
      this.logger.warn(
        `Letter ${kind} to user ${id} failed: ${error instanceof Error ? error.name : 'error'}`,
      );
    }
  }
}
