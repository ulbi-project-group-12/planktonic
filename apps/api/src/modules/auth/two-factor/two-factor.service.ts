import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEFAULT_LOCALE,
  type Locale,
  type TwoFactorLoginRequest,
  type TwoFactorSetupConfirmResponse,
  type TwoFactorSetupStartResponse,
  type TwoFactorStatusResponse,
} from '@app/contracts';
import { verify } from 'argon2';
import type { Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { productName } from '../../../core/mail/product-name.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { LoginAttemptsConnection } from '../login/login-attempts.connection.js';
import type { AttemptOutcome } from '../login/login-attempts.store.js';
import { type IssuedSession, SessionIssuer } from '../session/session-issuer.js';
import { generateTotpSecret, matchTotpStep } from './totp.js';
import {
  backupCodeHash,
  decryptTotpSecret,
  encryptTotpSecret,
  generateBackupCodes,
  normalizeBackupCode,
  randomTicket,
} from './two-factor.secrets.js';
import { TwoFactorRepository, type TwoFactorUser } from './two-factor.repository.js';

const LOGIN_CHALLENGE_TTL_MS = 5 * 60_000;

@Injectable()
export class TwoFactorService {
  constructor(
    private readonly repository: TwoFactorRepository,
    private readonly sessions: SessionIssuer,
    private readonly attempts: LoginAttemptsConnection,
    private readonly config: ConfigService<Env, true>,
  ) {}

  private refreshSecret(): string {
    const secret = this.config.get('JWT_REFRESH_SECRET', { infer: true });
    if (!secret) throw apiError(503, 'service.unavailable', { message: 'Login is unavailable' });
    return secret;
  }

  status(user: AuthenticatedUser): Promise<TwoFactorStatusResponse> {
    return this.repository.status(user.id);
  }

  /** Starts setup. The clear secret leaves the api only in this answer, for the QR/manual key. */
  async startSetup(user: AuthenticatedUser): Promise<TwoFactorSetupStartResponse> {
    const refreshSecret = this.refreshSecret();
    const row = await this.requireUser(user.id);
    if (row.totpEnabledAt) throw apiError(409, 'auth.two_factor_already_enabled');

    const secret = generateTotpSecret();
    await this.repository.savePendingSecret(user.id, encryptTotpSecret(secret, refreshSecret));
    const issuer = await productName(this.config.get('PRODUCT_NAME', { infer: true }));
    const label = encodeURIComponent(`${issuer}:${row.email}`);
    const otpauthUrl =
      `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}` +
      '&algorithm=SHA1&digits=6&period=30';
    return { secret, otpauthUrl };
  }

  async confirmSetup(
    user: AuthenticatedUser,
    code: string,
  ): Promise<TwoFactorSetupConfirmResponse> {
    const refreshSecret = this.refreshSecret();
    const row = await this.requireUser(user.id);
    if (row.totpEnabledAt) throw apiError(409, 'auth.two_factor_already_enabled');
    if (!row.totpSecretEncrypted) throw apiError(409, 'auth.two_factor_setup_not_started');

    const secret = decryptTotpSecret(row.totpSecretEncrypted, refreshSecret);
    const step = matchTotpStep(secret, code);
    if (step === null) throw apiError(401, 'auth.two_factor_invalid');

    const recoveryCodes = generateBackupCodes();
    const hashes = recoveryCodes.map((recoveryCode) =>
      backupCodeHash(user.id, recoveryCode, refreshSecret),
    );
    const enabled = await this.repository.enable(user.id, row.totpSecretEncrypted, step, hashes);
    if (!enabled) throw apiError(409, 'auth.two_factor_already_enabled');
    return { recoveryCodes };
  }

  async disable(user: AuthenticatedUser, password: string, code: string): Promise<void> {
    const row = await this.requireEnabledUser(user.id);
    await this.requirePassword(row, password);
    await this.requireSecondFactor(row, code);
    await this.repository.disable(user.id);
  }

  async regenerateRecoveryCodes(
    user: AuthenticatedUser,
    password: string,
    code: string,
  ): Promise<TwoFactorSetupConfirmResponse> {
    const refreshSecret = this.refreshSecret();
    const row = await this.requireEnabledUser(user.id);
    await this.requirePassword(row, password);
    await this.requireSecondFactor(row, code);
    const recoveryCodes = generateBackupCodes();
    await this.repository.replaceBackupCodes(
      user.id,
      recoveryCodes.map((recoveryCode) => backupCodeHash(user.id, recoveryCode, refreshSecret)),
    );
    return { recoveryCodes };
  }

  /** Creates the half-authenticated ticket after a password login has verified the password. */
  async createLoginChallenge(userId: string, passwordHash: string): Promise<string> {
    const ticket = randomTicket();
    await this.repository.createLoginChallenge(
      userId,
      ticket,
      passwordHash,
      new Date(Date.now() + LOGIN_CHALLENGE_TTL_MS),
    );
    return ticket;
  }

  /**
   * Completes a password login's second step. The ticket carries no authority by itself: it only
   * names the database row where the already verified password hash waits for this one session.
   */
  async completeLogin(
    { ticket, code }: TwoFactorLoginRequest,
    ip: string,
    userAgent?: string,
    locale: Locale = DEFAULT_LOCALE,
  ): Promise<IssuedSession> {
    this.sessions.secrets();
    const challenge = await this.repository.findLoginChallenge(ticket);
    if (
      !challenge ||
      challenge.consumedAt ||
      challenge.expiresAt <= new Date() ||
      challenge.user.deactivatedAt
    ) {
      throw apiError(401, 'auth.two_factor_challenge_invalid');
    }

    const admission = await this.attempts.run((store) => store.begin(challenge.user.email, ip));
    if ('retryAfterMs' in admission) {
      throw new HttpException(
        {
          statusCode: 429,
          code: 'auth.too_many_login_attempts',
          message: 'Too many login attempts',
          retryAfterSeconds: Math.ceil(admission.retryAfterMs / 1000),
        },
        429,
      );
    }

    let outcome: AttemptOutcome = 'cancelled';
    try {
      const row = await this.requireEnabledUser(challenge.userId);
      const valid = await this.verifySecondFactor(row, code);
      if (!valid) {
        outcome = 'failure';
        throw apiError(401, 'auth.two_factor_invalid');
      }
      const consumed = await this.repository.consumeLoginChallenge(challenge.id);
      if (!consumed) throw apiError(401, 'auth.two_factor_challenge_invalid');

      const session = await this.sessions.issueForPassword(
        challenge.userId,
        challenge.passwordHash,
        userAgent,
        locale,
      );
      if (!session) throw apiError(401, 'auth.two_factor_challenge_invalid');
      outcome = 'success';
      return session;
    } finally {
      await this.attempts.run((store) =>
        store.finish(challenge.user.email, ip, admission.id, outcome),
      );
    }
  }

  private async requireUser(userId: string): Promise<TwoFactorUser> {
    const row = await this.repository.findUser(userId);
    if (!row || row.deactivatedAt) throw apiError(401, 'auth.unauthorized');
    return row;
  }

  private async requireEnabledUser(userId: string): Promise<TwoFactorUser> {
    const row = await this.requireUser(userId);
    if (!row.totpEnabledAt || !row.totpSecretEncrypted) {
      throw apiError(409, 'auth.two_factor_not_enabled');
    }
    return row;
  }

  private async requirePassword(row: TwoFactorUser, password: string): Promise<void> {
    if (!row.passwordHash.startsWith('$argon2id$') || !(await verify(row.passwordHash, password))) {
      throw apiError(401, 'auth.invalid_credentials');
    }
  }

  private async requireSecondFactor(row: TwoFactorUser, code: string): Promise<void> {
    if (!(await this.verifySecondFactor(row, code))) throw apiError(401, 'auth.two_factor_invalid');
  }

  private async verifySecondFactor(row: TwoFactorUser, code: string): Promise<boolean> {
    const refreshSecret = this.refreshSecret();
    if (/^\d{6}$/u.test(code)) {
      if (!row.totpSecretEncrypted) return false;
      const step = matchTotpStep(decryptTotpSecret(row.totpSecretEncrypted, refreshSecret), code);
      return step !== null && this.repository.acceptTotpStep(row.id, step);
    }
    return this.repository.consumeBackupCode(
      row.id,
      backupCodeHash(row.id, normalizeBackupCode(code), refreshSecret),
    );
  }
}
