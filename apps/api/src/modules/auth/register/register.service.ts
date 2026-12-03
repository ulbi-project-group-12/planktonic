import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_LOCALE,
  errorMessage,
  fieldConflictIssue,
  type Locale,
  type RegisterConflictResponse,
  type RegisterRequest,
  type RegisterResponse,
  type ValidationErrorResponse,
} from '@app/contracts';
import { argon2id, hash } from 'argon2';
import { EmailVerificationService } from '../email-verification/email-verification.service.js';
import { PasswordBreachService } from './password-breach.service.js';
import { RegisterRepository } from './register.repository.js';

@Injectable()
export class RegisterService {
  private readonly logger = new Logger('Register');

  constructor(
    private readonly repository: RegisterRepository,
    private readonly passwordBreach: PasswordBreachService,
    private readonly verification: EmailVerificationService,
  ) {}

  /**
   * `locale` is the language the person registered in (the request's, UL-451); it becomes the
   * account's saved language.
   */
  async register(
    { name, email, password }: RegisterRequest,
    locale: Locale = DEFAULT_LOCALE,
    context: { ip: string; acceptLanguage?: string } = { ip: '' },
  ): Promise<RegisterResponse> {
    if (await this.passwordBreach.isBlocked(password)) {
      const response: ValidationErrorResponse = {
        statusCode: 400,
        code: 'validation.failed',
        message: 'Validation failed',
        issues: [fieldConflictIssue('password', 'auth.password_compromised')],
      };
      throw new BadRequestException(response);
    }

    const passwordHash = await hash(password, { type: argon2id });
    // UL-158: the first confirmation token is stored with the account (one transaction, see the
    // repository) and its letter goes out after the answer. With mail off nothing is stored:
    // the tokens are useless without a way to send them, and the first resend starts fresh.
    // The first letter spends the same client quota as resends. Above the quota the account is
    // still created without a token: blocking registration would hand one client a lock on every
    // registration behind its shared IP, while the resend window lets the owner in later.
    let maySendFirstLetter = false;
    if (this.verification.mailEnabled) {
      try {
        maySendFirstLetter = await this.verification.consumeInitialLetter(context.ip);
      } catch {
        // Registration must not depend on Redis. Without the shared counter the safe answer is
        // simply not to send the first letter; the ordinary resend becomes available with Redis.
        maySendFirstLetter = false;
      }
    }
    const prepared = maySendFirstLetter ? this.verification.prepare() : null;
    const user = await this.repository.create(
      name,
      email,
      passwordHash,
      locale,
      prepared && {
        id: prepared.id,
        tokenHash: prepared.tokenHash,
        requestIp: context.ip || null,
        expiresAt: prepared.expiresAt,
      },
    );
    if (user === null) {
      // The conflict wrote nothing and sends no letter, so the slot consumed for it goes back:
      // otherwise repeated attempts at a taken address would burn the shared IP quota of every
      // honest registration behind the same client.
      if (maySendFirstLetter) await this.verification.refundInitialLetter(context.ip);
      const response: RegisterConflictResponse = {
        statusCode: 409,
        code: 'auth.email_taken',
        message: errorMessage('auth.email_taken'),
        issues: [fieldConflictIssue('email', 'auth.email_taken')],
      };
      throw new ConflictException(response);
    }
    if (prepared) {
      // After the answer and never in it: mail latency must not hold the registration, and a
      // lost letter only means the user resends from the confirmation screen.
      void this.verification
        .sendLetter({ id: user.id, email: user.email, locale }, prepared, context.acceptLanguage)
        .catch(() => {
          this.logger.warn(`Confirmation letter of user=${user.id} could not be sent`);
        });
    }
    return { id: user.id, name: user.name, email: user.email };
  }
}
