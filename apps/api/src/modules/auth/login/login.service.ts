import { SessionClient } from '../session/session-client.js';
import { HttpException, Injectable } from '@nestjs/common';
import { DEFAULT_LOCALE, type Locale, type LoginRequest } from '@app/contracts';
import { verify } from 'argon2';
import { LoginAttemptsConnection } from './login-attempts.connection.js';
import type { AttemptOutcome } from './login-attempts.store.js';
import { LoginRepository } from './login.repository.js';
import { type IssuedSession, SessionIssuer } from '../session/session-issuer.js';
import { TwoFactorService } from '../two-factor/two-factor.service.js';
import { apiError } from '../../../core/errors/api-error.js';

// Match registration's Argon2id cost even when the account has no usable password.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$dn9YKrkPZQwCe7HU2QLvIQ$CY2akyOO+xFZU7CaoEt1pS6jeDALiqq82mEO5F1SX44';

export type LoginResult = IssuedSession;

@Injectable()
export class LoginService {
  constructor(
    private readonly repository: LoginRepository,
    private readonly sessions: SessionIssuer,
    private readonly attempts: LoginAttemptsConnection,
    private readonly twoFactor: TwoFactorService,
  ) {}

  async login(
    { email, password }: LoginRequest,
    ip: string,
    userAgent?: string,
    locale: Locale = DEFAULT_LOCALE,
    client: SessionClient = SessionClient.WEB,
  ): Promise<LoginResult> {
    this.sessions.secrets();

    const admission = await this.attempts.run((store) => store.begin(email, ip));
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
      const user = await this.repository.findByEmail(email);
      const passwordHash = user?.passwordHash.startsWith('$argon2id$') ? user.passwordHash : null;
      const matches = await verify(passwordHash ?? DUMMY_PASSWORD_HASH, password);
      if (!user || !passwordHash || !matches) {
        outcome = 'failure';
        throw apiError(401, 'auth.invalid_credentials');
      }

      if (user.deactivatedAt) {
        // Said only after the right password (UL-565), before the second factor: a wrong one gets
        // the usual answer. Neither a failure nor a success, so the counters stay as they are.
        outcome = 'challenge';
        throw apiError(403, 'auth.account_blocked');
      }

      if (user.totpEnabledAt) {
        // Half-authenticated state (UL-161): no token and no session yet, only a short-lived
        // database challenge. The ticket names that row; it cannot call any authenticated route.
        const twoFactorTicket = await this.twoFactor.createLoginChallenge(user.id, passwordHash);
        if (twoFactorTicket === null) {
          // A reset replaced the password after it was verified: the same answer as a wrong one.
          outcome = 'failure';
          throw apiError(401, 'auth.invalid_credentials');
        }
        // A correct password alone is not a successful sign-in. It must not clear the failure
        // counters either: otherwise whoever knows the password could reset the second-factor
        // throttling before every guessed code. Only completing the challenge is a success.
        outcome = 'challenge';
        throw new HttpException(
          {
            statusCode: 401,
            code: 'auth.two_factor_required',
            message: 'Two-factor authentication required',
            error: 'Unauthorized',
            twoFactorTicket,
          },
          401,
        );
      }

      // The language of the first sign-in is saved with the session, or not at all. The session
      // is written only while the verified hash is still the account's: the first email-link sign-in
      // may have dropped the password since (UL-468), and then this login is a failed one.
      const session = await this.sessions.issueForPassword(
        user.id,
        passwordHash,
        userAgent,
        locale,
        null,
        client,
      );
      if (!session) {
        outcome = 'failure';
        throw apiError(401, 'auth.invalid_credentials');
      }
      outcome = 'success';
      return session;
    } finally {
      await this.attempts.run((store) => store.finish(email, ip, admission.id, outcome));
    }
  }
}
