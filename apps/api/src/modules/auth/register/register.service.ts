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
import { SettingsService } from '../../../core/settings/settings.service.js';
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
    private readonly settings: SettingsService,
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
    // The contract checks the code floor; `security.password_min_length` may only raise it (UL-545).
    const minimum = this.settings.get('security.password_min_length');
    // Code points, as the contract counts them.
    if (Array.from(password).length < minimum) {
      const response: ValidationErrorResponse = {
        statusCode: 400,
        code: 'validation.failed',
        message: 'Validation failed',
        issues: [
          {
            path: 'password',
            code: 'auth.password_too_short',
            message: errorMessage('auth.password_too_short', { minimum }),
            params: { minimum },
          },
        ],
      };
      throw new BadRequestException(response);
    }
    if (
      this.settings.get('security.password_breach_check') &&
      (await this.passwordBreach.isBlocked(password))
    ) {
      const response: ValidationErrorResponse = {
        statusCode: 400,
        code: 'validation.failed',
        message: 'Validation failed',
        issues: [fieldConflictIssue('password', 'auth.password_compromised')],
      };
      throw new BadRequestException(response);
    }

    const passwordHash = await hash(password, { type: argon2id });
    const user = await this.repository.create(name, email, passwordHash, locale);
    if (user === null) {
      const response: RegisterConflictResponse = {
        statusCode: 409,
        code: 'auth.email_taken',
        message: errorMessage('auth.email_taken'),
        issues: [fieldConflictIssue('email', 'auth.email_taken')],
      };
      throw new ConflictException(response);
    }
    // UL-158: the first letter goes out only now that the account exists. The client quota it
    // spends (shared with resends) is never burnt by a conflicted attempt above, and blocking
    // registration over the quota would hand one client a lock on every registration behind its
    // shared IP — so above the quota the account simply starts without a letter and the resend
    // window lets the owner in later. Awaited, so the token exists before the answer and the
    // confirm screen can resend at once; the letter itself leaves after the answer.
    if (this.verification.mailEnabled) {
      await this.verification.issueFirstLetter(
        { id: user.id, email: user.email, locale },
        { ip: context.ip, acceptLanguage: context.acceptLanguage },
      );
    }
    return { id: user.id, name: user.name, email: user.email };
  }
}
