import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import {
  ACCOUNT_IMPERSONATION_EVENT,
  type ExchangeImpersonationResponse,
  IMPERSONATION_MAX_MINUTES,
  type ImpersonationStatusResponse,
  type StartImpersonationRequest,
  type StartImpersonationResponse,
} from '@app/contracts';
import type { ImpersonationActor } from '../../core/access/actor-context.js';
import { AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { MailService } from '../../core/mail/mail.service.js';
import { letterLocale } from '../../core/mail/mail-locale.js';
import { impersonationNoticeLetter } from '../../core/mail/templates/impersonation-notice.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { SessionSockets } from '../../core/realtime/session-sockets.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { settingsProductName } from '../../core/settings/settings.product-name.js';
import type { ImpersonationEndReason, Prisma } from '../../generated/prisma/client.js';
import type { AdminRequestFacts } from '../admin/admin-mode.service.js';
import { SessionIssuer } from '../auth/session/session-issuer.js';
import { type EndedImpersonation, ImpersonationRepository } from './impersonation.repository.js';

const MINUTE_MS = 60_000;
/** The handoff ticket is spent at once by the admin's browser; a minute is plenty. */
const HANDOFF_TTL_MS = MINUTE_MS;

interface Caller {
  userId: string;
  sessionId: string;
  request: AdminRequestFacts;
}

type EndActor =
  { kind: 'user'; userId: string; sessionId: string } | { kind: 'system'; name: string };

const hashHandoff = (handoff: string) => createHash('sha256').update(handoff).digest('hex');

/**
 * Support sign-in as a user, "support without content" (UL-550, ADR-0007 §7). A separate session
 * of the user's account, read-only, PUBLIC channels only, at most 30 minutes and never past the
 * admin's Admin Mode, journaled request by request, announced to the user by letter and in-app.
 */
@Injectable()
export class ImpersonationService {
  private readonly logger = new Logger(ImpersonationService.name);

  constructor(
    private readonly repository: ImpersonationRepository,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly issuer: SessionIssuer,
    private readonly sockets: SessionSockets,
    private readonly publisher: RealtimePublisher,
    private readonly mail: MailService,
  ) {}

  /** The switch: env IMPERSONATION_ENABLED and the setting that can only turn it off (§7.9). */
  get enabled(): boolean {
    return this.settings.get('impersonation.enabled');
  }

  async start(
    caller: Caller,
    body: StartImpersonationRequest,
  ): Promise<StartImpersonationResponse> {
    // Off, the feature does not exist: the same 404 as an unknown route.
    if (!this.enabled) throw apiError(404, 'impersonation.not_found');
    if (body.userId === caller.userId) throw apiError(403, 'impersonation.target_forbidden');

    // A sign-in of this admin that no longer holds but is not swept yet must not answer 409.
    for (const stale of await this.repository.listStale(caller.userId)) {
      await this.end(stale.id, stale.reason);
    }

    const impersonationId = randomUUID();
    const sessionId = randomUUID();
    const handoff = randomBytes(32).toString('base64url');
    const now = Date.now();

    const started = await this.repository.transaction(async (tx) => {
      const parent = await this.repository.lockParent(tx, caller.userId, caller.sessionId);
      if (!parent?.adminModeUntil || parent.adminModeUntil.getTime() <= now) {
        throw apiError(403, 'platform.admin_mode_required');
      }
      const target = await this.repository.lockTarget(tx, body.userId);
      if (!target) throw apiError(404, 'impersonation.not_found');
      // §7.7: never another platform admin (their rights would leak), never a closed account.
      if (target.platformRole !== null || target.deactivatedAt !== null) {
        throw apiError(403, 'impersonation.target_forbidden');
      }
      const expiresAt = new Date(
        Math.min(now + IMPERSONATION_MAX_MINUTES * MINUTE_MS, parent.adminModeUntil.getTime()),
      );
      const created = await this.repository.create(tx, {
        impersonationId,
        sessionId,
        adminUserId: caller.userId,
        targetUserId: target.id,
        parentSessionId: caller.sessionId,
        reason: body.reason,
        ticketRef: body.ticketRef,
        handoffHash: hashHandoff(handoff),
        handoffExpiresAt: new Date(now + HANDOFF_TTL_MS),
        expiresAt,
      });
      if (!created) throw apiError(409, 'impersonation.already_active');
      await this.audit.record(tx, {
        actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
        action: 'impersonation.start',
        target: { type: 'impersonation', id: impersonationId },
        subjectUserId: target.id,
        impersonationId,
        reason: body.reason,
        maskFieldNames: false,
        request: caller.request,
        after: { ticketRef: body.ticketRef, expiresAt: expiresAt.toISOString() },
      });
      return { target, expiresAt };
    });

    this.logger.log(
      `Impersonation started id=${impersonationId} admin=${caller.userId} user=${started.target.id}`,
    );
    await this.announceSafely(started.target, {
      impersonationId,
      state: 'started' as const,
      reason: body.reason,
      ticketRef: body.ticketRef,
      expiresAt: started.expiresAt,
    });
    return { impersonationId, handoff, expiresAt: started.expiresAt.toISOString() };
  }

  /** Spends the one-time ticket for the impersonation session's access token. */
  async exchange(handoff: string): Promise<ExchangeImpersonationResponse> {
    if (!this.enabled) throw apiError(404, 'impersonation.not_found');
    const spent = await this.repository.spendHandoff(hashHandoff(handoff));
    if (!spent) throw apiError(403, 'impersonation.handoff_invalid');
    const accessToken = await this.issuer.signImpersonationAccess(
      spent.targetUserId,
      spent.sessionId,
      spent.expiresAt,
    );
    return { accessToken, expiresAt: spent.expiresAt.toISOString() };
  }

  /** What the impersonation session shows about itself (the banner of the admin's tab). */
  async status(impersonation: ImpersonationActor): Promise<ImpersonationStatusResponse> {
    const row = await this.repository.findStatus(impersonation.id);
    if (!row) throw apiError(404, 'impersonation.not_found');
    return {
      impersonationId: row.id,
      userId: row.targetUserId,
      adminName: row.admin.name,
      reason: row.reason,
      ticketRef: row.ticketRef,
      startedAt: row.startedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  /** The impersonation session ends itself. */
  async stopSelf(impersonation: ImpersonationActor): Promise<void> {
    const ended = await this.end(impersonation.id, 'STOPPED', {
      kind: 'user',
      userId: impersonation.adminUserId,
      sessionId: impersonation.parentSessionId,
    });
    if (!ended) throw apiError(404, 'impersonation.not_found');
  }

  /** The admin ends one of their sign-ins from the admin panel. */
  async stopByAdmin(caller: Caller, impersonationId: string): Promise<void> {
    if (!(await this.repository.findOpenByAdmin(caller.userId, impersonationId))) {
      throw apiError(404, 'impersonation.not_found');
    }
    const ended = await this.end(
      impersonationId,
      'STOPPED',
      { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
      caller.request,
    );
    if (!ended) throw apiError(404, 'impersonation.not_found');
  }

  /**
   * Ends one open sign-in: the row and the session in one transaction with the audit record, then
   * its sockets are dropped and the user is told. False when it had already ended.
   */
  async end(
    impersonationId: string,
    reason: ImpersonationEndReason,
    actor: EndActor = { kind: 'system', name: 'impersonation' },
    request?: AdminRequestFacts,
  ): Promise<boolean> {
    const ended = await this.repository.transaction((tx) =>
      this.endIn(tx, impersonationId, reason, actor, request),
    );
    if (!ended) return false;
    this.afterEnd(ended.sessionId, ended.targetUserId, impersonationId, reason);
    return true;
  }

  /**
   * Ends every open sign-in into an account whose sessions an admin ends (UL-565), in the caller's
   * transaction with the user's row locked. After the commit call the returned function: it drops
   * the sockets and tells the user, as any other end does.
   */
  async endAllInto(
    tx: Prisma.TransactionClient,
    targetUserId: string,
    actor: EndActor,
    request: AdminRequestFacts,
  ): Promise<() => void> {
    const ended: EndedImpersonation[] = [];
    for (const id of await this.repository.listOpenIdsInto(tx, targetUserId)) {
      const row = await this.endIn(tx, id, 'STOPPED', actor, request);
      if (row) ended.push(row);
    }
    return () => {
      for (const row of ended) this.afterEnd(row.sessionId, row.targetUserId, row.id, 'STOPPED');
    };
  }

  /** The row, the session and the audit record of one end. Null when it had already ended. */
  private async endIn(
    tx: Prisma.TransactionClient,
    impersonationId: string,
    reason: ImpersonationEndReason,
    actor: EndActor,
    request?: AdminRequestFacts,
  ): Promise<EndedImpersonation | null> {
    const row = await this.repository.end(tx, impersonationId, reason);
    if (!row) return null;
    await this.audit.record(tx, {
      actor,
      action: 'impersonation.end',
      target: { type: 'impersonation', id: row.id },
      subjectUserId: row.targetUserId,
      impersonationId: row.id,
      maskFieldNames: false,
      request,
      after: { endReason: reason },
    });
    return row;
  }

  /**
   * After the commit of an end (here or in the settings hook): the session's sockets drop at once,
   * and the user is told in-app and by letter (§7.8, ticket criterion 13). Never throws.
   */
  afterEnd(
    sessionId: string | null,
    targetUserId: string,
    impersonationId: string,
    reason: ImpersonationEndReason,
  ): void {
    if (sessionId) this.sockets.disconnectSession(sessionId);
    this.logger.log(`Impersonation ended id=${impersonationId} reason=${reason}`);
    void this.announceEnd(impersonationId).catch((error: unknown) => {
      this.logger.warn(
        `Impersonation end notice failed id=${impersonationId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private async announceEnd(impersonationId: string): Promise<void> {
    const notice = await this.repository.findNotice(impersonationId);
    // Not ended after all (the settings transaction that ended it rolled back): no notice.
    if (!notice?.endedAt) return;
    await this.announce(notice.target, {
      impersonationId,
      state: 'ended',
      reason: notice.reason,
      ticketRef: notice.ticketRef,
      expiresAt: notice.endedAt,
    });
  }

  /** The start is committed: a failed notice must not turn it into a 500 and lose the ticket. */
  private async announceSafely(
    ...args: Parameters<ImpersonationService['announce']>
  ): Promise<void> {
    try {
      await this.announce(...args);
    } catch (error) {
      this.logger.warn(
        `Impersonation start notice failed id=${args[1].impersonationId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** §7.8: the user learns by letter (durable) and in-app (their live sessions). */
  private async announce(
    target: { id: string; email: string; locale: string | null },
    notice: {
      impersonationId: string;
      state: 'started' | 'ended';
      reason: string;
      ticketRef: string;
      /** The latest end of a started sign-in; the end of an ended one. */
      expiresAt: Date;
    },
  ): Promise<void> {
    this.publisher.publish(userRoom(target.id), ACCOUNT_IMPERSONATION_EVENT, {
      ...notice,
      expiresAt: notice.expiresAt.toISOString(),
    });
    const locale = letterLocale(
      target.locale === 'ru' ? 'ru' : target.locale === 'en' ? 'en' : null,
      undefined,
    );
    const letter = impersonationNoticeLetter(locale, {
      state: notice.state,
      productName: await settingsProductName(this.settings),
      reason: notice.reason,
      ticketRef: notice.ticketRef,
      until: `${notice.expiresAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    });
    // MailService.send never rejects; the in-app notice and the journal stand without the letter.
    await this.mail.send('impersonation-notice', {
      to: target.email,
      ...letter,
      idempotencyKey: `impersonation-notice/${notice.impersonationId}/${notice.state}`,
    });
  }
}
