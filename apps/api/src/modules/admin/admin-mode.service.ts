import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AdminModeResponse } from '@app/contracts';
import { AuditService } from '../../core/audit/audit.service.js';
import type { Env } from '../../core/config/env.js';
import { apiError } from '../../core/errors/api-error.js';
import { TwoFactorService } from '../auth/two-factor/two-factor.service.js';
import { AdminModeRepository } from './admin-mode.repository.js';

const MINUTE_MS = 60_000;

/** The request facts an audit row keeps (ADR-0007 §6): never a body or a code. */
export interface AdminRequestFacts {
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

interface Caller {
  userId: string;
  sessionId: string;
  request: AdminRequestFacts;
}

function closed(): AdminModeResponse {
  return { active: false, expiresAt: null };
}

/**
 * Admin Mode (UL-544, ADR-0007 §4): a platform admin re-enters the second factor and the current
 * session may use platform routes until `admin_mode_until`. Bound to the session: sign-out,
 * revocation or expiry of the session end it too, and the explicit exit clears it. Entering,
 * leaving and every wrong code are written to the audit journal.
 *
 * The re-entry is the step-up of TwoFactorService.verifyStepUp, the shared mechanism UL-484 can
 * build on: the same code check, replay protection and attempt budget as the sign-in second step.
 */
@Injectable()
export class AdminModeService {
  constructor(
    private readonly repository: AdminModeRepository,
    private readonly twoFactor: TwoFactorService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** How long one entry lasts. Env only (ADR-0007 §5), one hour by default. */
  private ttlMs(): number {
    return this.config.get('ADMIN_MODE_TTL_MINUTES', { infer: true }) * MINUTE_MS;
  }

  async status({ userId, sessionId }: Omit<Caller, 'request'>): Promise<AdminModeResponse> {
    const until = await this.repository.findUntil(userId, sessionId);
    if (!until || until.getTime() <= Date.now()) return closed();
    return { active: true, expiresAt: until.toISOString() };
  }

  async enter({ userId, sessionId, request }: Caller, code: string): Promise<AdminModeResponse> {
    const actor = { kind: 'user' as const, userId, sessionId };
    const target = { type: 'session', id: sessionId };
    if (!(await this.twoFactor.verifyStepUp(userId, code))) {
      await this.repository.transaction((tx) =>
        this.audit.record(tx, { actor, action: 'admin_mode.enter_failed', target, request }),
      );
      // 403, not 401: the access token was accepted, only the re-entered code was wrong.
      throw apiError(403, 'auth.two_factor_invalid');
    }

    // A fresh entry starts a fresh hour; it never extends past now + TTL.
    const until = new Date(Date.now() + this.ttlMs());
    await this.repository.transaction(async (tx) => {
      if (!(await this.repository.open(tx, userId, sessionId, until))) {
        throw apiError(401, 'auth.unauthorized');
      }
      await this.audit.record(tx, {
        actor,
        action: 'admin_mode.enter',
        target,
        after: { adminModeUntil: until.toISOString() },
        request,
      });
    });
    return { active: true, expiresAt: until.toISOString() };
  }

  /** Idempotent: leaving a closed mode answers the same and writes nothing. */
  async exit({ userId, sessionId, request }: Caller): Promise<AdminModeResponse> {
    await this.repository.transaction(async (tx) => {
      const cleared = await this.repository.close(tx, userId, sessionId);
      if (!cleared) return;
      await this.audit.record(tx, {
        actor: { kind: 'user', userId, sessionId },
        action: 'admin_mode.exit',
        target: { type: 'session', id: sessionId },
        before: { adminModeUntil: cleared.toISOString() },
        after: { adminModeUntil: null },
        request,
      });
    });
    return closed();
  }
}
