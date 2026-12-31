import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  errorMessage,
  type Locale,
  type TwoFactorRecoveryCancelRequest,
  type TwoFactorRecoveryCancelResponse,
  type TwoFactorRecoveryRateLimitResponse,
  type TwoFactorRecoveryRequest,
  type TwoFactorRecoveryRequestResponse,
} from '@app/contracts';
import { AuditService } from '../../../core/audit/audit.service.js';
import {
  appPublicUrl,
  type Env,
  type TwoFactorKeyRing,
  twoFactorKeyRingFromEnv,
} from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { letterLocale } from '../../../core/mail/mail-locale.js';
import { MailService } from '../../../core/mail/mail.service.js';
import { twoFactorRecoveryLetter } from '../../../core/mail/templates/two-factor-recovery.js';
import { OutboxService } from '../../../core/outbox/outbox.service.js';
import type { TwoFactorRecoveryCompletedPayload } from '../../../core/outbox/outbox-events.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import type { RateLimitBucket } from '../../../core/rate-limit/rate-limit.store.js';
import { SessionSockets } from '../../../core/realtime/session-sockets.js';
import { settingsProductName } from '../../../core/settings/settings.product-name.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import {
  type ActivateRecoveryResult,
  type CancelledRecovery,
  hashRecoveryCancelToken,
  type RecoverableDraftRow,
  TwoFactorRecoveryRepository,
} from './two-factor-recovery.repository.js';
import type { Tx } from './two-factor.repository.js';
import { TwoFactorRecoveryQueue } from './two-factor-recovery.queue.js';
import {
  decryptRecoveryDraftToken,
  encryptRecoveryDraftToken,
  randomTicket,
} from './two-factor.secrets.js';
import { VoiceRevocationService } from '../../voice/voice-revocation.service.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ACTIVATE_RETRY_DELAYS_MS = [50, 150];
const MAX_DRAFT_RECOVERY_AGE_MS = DAY;

/** The recovery request limits, deliberately tighter than ordinary sign-in mail. */
const REQUEST_PER_USER = [
  { limit: 3, windowMs: 15 * MINUTE },
  { limit: 5, windowMs: DAY },
];
const REQUEST_PER_IP = [
  { limit: 10, windowMs: 15 * MINUTE },
  { limit: 30, windowMs: DAY },
];
const CANCEL_PER_IP = [{ limit: 30, windowMs: 15 * MINUTE }];

export interface TwoFactorRecoveryContext {
  ip: string;
  userAgent?: string;
  acceptLanguage?: string;
  requestId?: string | null;
}

function buckets(
  scope: string,
  subject: string,
  limits: readonly { limit: number; windowMs: number }[],
): RateLimitBucket[] {
  return limits.map(({ limit, windowMs }) => ({
    scope: `${scope}:${String(windowMs)}`,
    subject,
    limit,
    windowMs,
  }));
}

function tooManyRecoveryRequests(retryAfterMs: number): HttpException {
  const body: TwoFactorRecoveryRateLimitResponse = {
    statusCode: 429,
    code: 'auth.too_many_two_factor_recovery_requests',
    message: errorMessage('auth.too_many_two_factor_recovery_requests'),
    error: 'Too Many Requests',
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
  return new HttpException(body, 429);
}

function utcMinute(when: Date): string {
  return `${when.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * Self-service recovery after the authenticator and every backup code are lost (UL-486). The
 * first factor has already been proved, so the half-authenticated ticket names the account; the
 * confirmed mailbox and the delay are the protection, never secrecy of the ticket. Completion is
 * bound to the exact TOTP generation and refuses platform admins: their reset stays CLI-only.
 */
@Injectable()
export class TwoFactorRecoveryService {
  private readonly logger = new Logger(TwoFactorRecoveryService.name);

  constructor(
    private readonly repository: TwoFactorRecoveryRepository,
    private readonly mail: MailService,
    private readonly limiter: RateLimiter,
    private readonly config: ConfigService<Env, true>,
    private readonly settings: SettingsService,
    private readonly queue: TwoFactorRecoveryQueue,
    // Outbox and audit come from global modules; they are absent only in auth tests that build
    // AuthModule alone. In the real app and worker the completion letter must reach the outbox.
    @Optional() private readonly outbox?: OutboxService,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly sockets?: SessionSockets,
    @Optional() private readonly voice?: VoiceRevocationService,
  ) {}

  async request(
    body: TwoFactorRecoveryRequest,
    context: TwoFactorRecoveryContext,
  ): Promise<TwoFactorRecoveryRequestResponse> {
    if (!this.mail.enabled) {
      throw apiError(503, 'service.unavailable', { message: 'Account recovery is unavailable' });
    }
    const ipLimit = await this.limiter.consume(
      buckets('two-factor-recovery:request:ip', context.ip, REQUEST_PER_IP),
    );
    if (!ipLimit.allowed) throw tooManyRecoveryRequests(ipLimit.retryAfterMs);

    const challenge = await this.repository.findChallengeUser(body.ticket);
    if (
      !challenge ||
      challenge.consumedAt ||
      challenge.expiresAt <= new Date() ||
      challenge.user.deactivatedAt
    ) {
      throw apiError(401, 'auth.two_factor_challenge_invalid');
    }
    const user = challenge.user;
    const userLimit = await this.limiter.consume(
      buckets('two-factor-recovery:request:user', user.id, REQUEST_PER_USER),
    );
    if (!userLimit.allowed) throw tooManyRecoveryRequests(userLimit.retryAfterMs);

    // Platform admins are never recovered through mail (ADR-0007 §4); a mailbox proves nothing
    // for them. The same is true of an address whose ownership was never proved.
    if (
      user.platformRole !== null ||
      user.totpEnabledAt === null ||
      user.emailVerifiedAt === null
    ) {
      throw apiError(409, 'auth.two_factor_recovery_unavailable');
    }

    const token = randomTicket();
    const executeAt = new Date(
      Date.now() + this.config.get('TWO_FACTOR_RECOVERY_DELAY_SECONDS', { infer: true }) * 1000,
    );
    const ring = this.keyRing();
    const draftTokenEncrypted = ring ? encryptRecoveryDraftToken(token, ring) : null;
    const created = await this.repository.createDraft(
      {
        userId: user.id,
        challengeId: challenge.id,
        cancelTokenHash: hashRecoveryCancelToken(token),
        draftTokenEncrypted,
        executeAt,
      },
      async (tx, row) => {
        await this.audit?.record(tx, {
          actor: { kind: 'user', userId: user.id },
          action: 'two_factor.recovery_requested',
          target: { type: 'two_factor_recovery', id: row.id },
          subjectUserId: user.id,
          after: { status: 'DRAFT', executeAt: row.executeAt.toISOString() },
          request: {
            requestId: context.requestId ?? null,
            ip: context.ip,
            userAgent: context.userAgent ?? null,
          },
        });
      },
    );
    if (created.status === 'deactivated' || created.status === 'invalid_challenge') {
      throw apiError(401, 'auth.two_factor_challenge_invalid');
    }
    if (created.status === 'unavailable') {
      throw apiError(409, 'auth.two_factor_recovery_unavailable');
    }

    const sent = await this.sendStartedLetter(
      user,
      token,
      created.executeAt,
      context.acceptLanguage,
    );
    if (!sent) {
      await this.repository.discardDraft(created.id);
      throw apiError(503, 'service.unavailable', { message: 'Account recovery is unavailable' });
    }
    const activated = await this.activateWithRetry(created.id, context, user.id);
    if (activated.outcome === 'activated' || activated.outcome === 'already_pending') {
      await this.queue.enqueueOrLeaveToSweep({
        id: created.id,
        executeAt: activated.executeAt,
      });
      return { executeAt: activated.executeAt.toISOString() };
    }
    if (activated.outcome === 'failed') {
      await this.queue.enqueueActivation(created.id);
      throw apiError(503, 'service.unavailable', { message: 'Account recovery is unavailable' });
    }
    if (activated.outcome === 'unavailable') {
      throw apiError(409, 'auth.two_factor_recovery_unavailable');
    }
    throw apiError(503, 'service.unavailable', { message: 'Account recovery is unavailable' });
  }

  /**
   * Worker activation for a DRAFT whose letter was already accepted by the mail transport when
   * the immediate DB update failed.
   */
  async activateConfirmedDraft(recoveryId: string): Promise<'activated' | 'skipped'> {
    const result = await this.activateRecord(recoveryId, {
      kind: 'system',
      name: 'two-factor-recovery-worker',
    });
    if (result.outcome === 'activated' || result.outcome === 'already_pending') {
      await this.queue.enqueueOrLeaveToSweep({ id: recoveryId, executeAt: result.executeAt });
      return 'activated';
    }
    return 'skipped';
  }

  /**
   * Sweep recovery for a DRAFT left behind by a crash or failed update: pushes `executeAt` out to
   * at least `Date.now() + delay` before re-confirming sending with an idempotency key bound to
   * that `executeAt`, so a swept recovery never completes without a full notice window.
   */
  async recoverPendingDraft(
    row: RecoverableDraftRow,
    now: Date,
  ): Promise<'activated' | 'discarded' | 'deferred'> {
    if (
      now.getTime() - row.createdAt.getTime() > MAX_DRAFT_RECOVERY_AGE_MS ||
      row.user.deactivatedAt !== null ||
      row.user.platformRole !== null ||
      row.user.emailVerifiedAt === null ||
      row.user.totpEnabledAt === null ||
      row.user.totpGeneration !== row.totpGeneration
    ) {
      await this.repository.discardDraft(row.id);
      return 'discarded';
    }
    const ring = this.keyRing();
    if (!ring || !row.draftTokenEncrypted) return 'deferred';
    let token: string;
    try {
      token = decryptRecoveryDraftToken(row.draftTokenEncrypted, ring);
    } catch (error) {
      this.logger.error(
        `Could not decrypt recovery draft ${row.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.repository.discardDraft(row.id);
      return 'discarded';
    }
    if (!this.mail.enabled) return 'deferred';
    const delayMs = this.config.get('TWO_FACTOR_RECOVERY_DELAY_SECONDS', { infer: true }) * 1000;
    const executeAt = new Date(Math.max(row.executeAt.getTime(), Date.now() + delayMs));
    if (!(await this.repository.updateDraftExecuteAt(row.id, row.executeAt, executeAt))) {
      return 'deferred';
    }
    const sent = await this.sendStartedLetter(row.user, token, executeAt, undefined);
    if (!sent) return 'deferred';
    const result = await this.activateRecord(row.id, {
      kind: 'system',
      name: 'two-factor-recovery-worker',
    });
    if (result.outcome === 'activated' || result.outcome === 'already_pending') {
      await this.queue.enqueueOrLeaveToSweep({ id: row.id, executeAt: result.executeAt });
      return 'activated';
    }
    return 'deferred';
  }

  private keyRing(): TwoFactorKeyRing | null {
    return twoFactorKeyRingFromEnv({
      TWO_FACTOR_ENCRYPTION_KEY: this.config.get('TWO_FACTOR_ENCRYPTION_KEY', { infer: true }),
      TWO_FACTOR_ENCRYPTION_KEYS: this.config.get('TWO_FACTOR_ENCRYPTION_KEYS', { infer: true }),
    });
  }

  private activateRecord(
    recoveryId: string,
    actor: { kind: 'user'; userId: string } | { kind: 'system'; name: string },
    context?: TwoFactorRecoveryContext,
  ): Promise<ActivateRecoveryResult> {
    return this.repository.activate(recoveryId, async (tx, state) => {
      await this.audit?.record(tx, {
        actor,
        action: 'two_factor.recovery_activated',
        target: { type: 'two_factor_recovery', id: recoveryId },
        subjectUserId: state.userId,
        before: { status: 'DRAFT' },
        after: { status: 'PENDING', executeAt: state.executeAt.toISOString() },
        meta: { supersededRecoveryIds: state.supersededIds },
        ...(context
          ? {
              request: {
                requestId: context.requestId ?? null,
                ip: context.ip,
                userAgent: context.userAgent ?? null,
              },
            }
          : {}),
      });
    });
  }

  private async activateWithRetry(
    recoveryId: string,
    context: TwoFactorRecoveryContext,
    userId: string,
  ): Promise<ActivateRecoveryResult | { outcome: 'failed' }> {
    for (let attempt = 0; attempt <= ACTIVATE_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await this.activateRecord(recoveryId, { kind: 'user', userId }, context);
      } catch (error) {
        this.logger.warn(
          `Failed to activate recovery ${recoveryId} (attempt ${String(attempt + 1)}): ${error instanceof Error ? error.message : String(error)}`,
        );
        const delay = ACTIVATE_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) return { outcome: 'failed' };
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    return { outcome: 'failed' };
  }

  async cancel(
    body: TwoFactorRecoveryCancelRequest,
    context: TwoFactorRecoveryContext,
  ): Promise<TwoFactorRecoveryCancelResponse> {
    const decision = await this.limiter.consume(
      buckets('two-factor-recovery:cancel:ip', context.ip, CANCEL_PER_IP),
    );
    if (!decision.allowed) throw tooManyRecoveryRequests(decision.retryAfterMs);

    const outcome = await this.repository.cancelByTokenHash(
      hashRecoveryCancelToken(body.token),
      (tx, row) => this.recordCancelled(tx, row, context),
    );
    if (outcome === 'missing') throw apiError(400, 'auth.two_factor_recovery_cancel_invalid');
    if (outcome === 'completed') throw apiError(409, 'auth.two_factor_recovery_completed');
    return { outcome };
  }

  /**
   * The audit row of a recovery cancelled by its owner's request, in the cancelling transaction:
   * the link of the letter, or a password reset, which names itself in `reason` (UL-811).
   */
  async recordCancelled(
    tx: Tx,
    row: CancelledRecovery,
    context: TwoFactorRecoveryContext,
    reason?: 'password_reset',
  ): Promise<void> {
    await this.audit?.record(tx, {
      actor: { kind: 'user', userId: row.userId },
      action: 'two_factor.recovery_cancelled',
      target: { type: 'two_factor_recovery', id: row.id },
      subjectUserId: row.userId,
      before: { status: row.status },
      after: { status: 'CANCELLED' },
      ...(reason ? { reason } : {}),
      request: {
        requestId: context.requestId ?? null,
        ip: context.ip,
        userAgent: context.userAgent ?? null,
      },
    });
  }

  /** After the commit that cancelled these recoveries: nothing of them waits in the queue. */
  async removeJobs(recoveryIds: readonly string[]): Promise<void> {
    for (const id of recoveryIds) await this.queue.removeOrLeaveAsNoop(id);
  }

  /**
   * The worker-side completion. The conditional row update is the idempotency boundary; the
   * completion letter and revoked-session disconnects commit as outbox rows with the recovery so
   * neither is lost on a worker crash or Redis outage.
   */
  async complete(recoveryId: string): Promise<'completed' | 'cancelled' | 'skipped'> {
    const result = await this.repository.complete(recoveryId, async (tx, state) => {
      if (state.kind === 'completed') {
        await this.audit?.record(tx, {
          actor: { kind: 'system', name: 'two-factor-recovery-worker' },
          action: 'two_factor.recovery_completed',
          target: { type: 'two_factor_recovery', id: recoveryId },
          subjectUserId: state.userId,
          before: { twoFactorEnabled: true },
          after: { twoFactorEnabled: false },
          meta: { revokedSessionCount: state.revokedSessionIds.length },
        });
        // The completion letter is part of the security flow, so it commits with the recovery and
        // is retried from the outbox; a direct send after the commit could be lost with the job.
        await this.outbox?.add(tx, 'two_factor.recovery_completed', {
          recoveryId,
          email: state.email,
          locale: state.locale,
          executeAt: state.executeAt.toISOString(),
        });
        if (state.revokedSessionIds.length > 0) {
          await this.outbox?.add(tx, 'two_factor.recovery_disconnect_sessions', {
            sessionIds: state.revokedSessionIds,
          });
          // The last locks of the transaction (ADR-0010).
          await this.voice?.recordSessions(tx, state.userId, state.revokedSessionIds);
        }
      } else {
        await this.audit?.record(tx, {
          actor: { kind: 'system', name: 'two-factor-recovery-worker' },
          action: 'two_factor.recovery_cancelled',
          target: { type: 'two_factor_recovery', id: recoveryId },
          subjectUserId: state.userId,
          after: { status: 'CANCELLED' },
          reason: state.reason,
        });
      }
    });
    if (result.outcome === 'completed') {
      for (const sessionId of result.revokedSessionIds) this.sockets?.disconnectSession(sessionId);
      return 'completed';
    }
    if (result.outcome === 'cancelled') return 'cancelled';
    return 'skipped';
  }

  /**
   * Publishes disconnects for an outbox job. Rejects when the relay cannot accept a command so
   * BullMQ retries; the api subscriber's local disconnect is idempotent.
   */
  async disconnectRevokedSessions(sessionIds: readonly string[]): Promise<void> {
    if (!this.sockets) return;
    for (const sessionId of sessionIds) {
      if (this.sockets.disconnectSessionNow) {
        await this.sockets.disconnectSessionNow(sessionId);
      } else {
        this.sockets.disconnectSession(sessionId);
      }
    }
  }

  private async sendStartedLetter(
    user: { email: string; locale: string | null },
    token: string,
    executeAt: Date,
    acceptLanguage: string | undefined,
  ): Promise<boolean> {
    const origin = appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
    const rendered = twoFactorRecoveryLetter(
      letterLocale(user.locale as Locale | null, acceptLanguage),
      {
        stage: 'started',
        executeAt: utcMinute(executeAt),
        // Fragment, never a query: browsers do not send it, so it reaches neither access logs nor Referer.
        actionUrl: `${origin}/login/two-factor/recovery/cancel#${token}`,
        logoUrl: `${origin}/brand/logo-light-640.png`,
        productName: await settingsProductName(this.settings),
      },
    );
    return this.mail.send('two-factor-recovery-started', {
      to: user.email,
      ...rendered,
      idempotencyKey: `two-factor-recovery-started/${hashRecoveryCancelToken(token)}/${String(executeAt.getTime())}`,
    });
  }

  /**
   * Sends the completion letter of an outbox job. False means the transport did not accept it;
   * the processor turns that into a failed attempt so the security notice is retried.
   */
  async sendCompletionLetter(payload: TwoFactorRecoveryCompletedPayload): Promise<boolean> {
    if (!this.mail.enabled) return false;
    const origin = appPublicUrl({
      APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }),
    });
    const rendered = twoFactorRecoveryLetter(
      letterLocale(payload.locale as Locale | null, undefined),
      {
        stage: 'completed',
        executeAt: utcMinute(new Date(payload.executeAt)),
        actionUrl: `${origin}/login`,
        logoUrl: `${origin}/brand/logo-light-640.png`,
        productName: await settingsProductName(this.settings),
      },
    );
    return this.mail.send('two-factor-recovery-completed', {
      to: payload.email,
      ...rendered,
      idempotencyKey: `two-factor-recovery-completed/${payload.recoveryId}`,
    });
  }
}
