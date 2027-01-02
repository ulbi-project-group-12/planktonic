import { ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_LOCALE,
  errorMessage,
  fieldConflictIssue,
  type Locale,
  type RegisterConflictResponse,
  type RegisterRequest,
  type RegisterResponse,
} from '@app/contracts';
import { argon2id, hash } from 'argon2';
import { apiError } from '../../../core/errors/api-error.js';
import { hashInviteToken } from '../../workspace/invite-token.js';
import { EmailVerificationService } from '../email-verification/email-verification.service.js';
import { PasswordPolicyService } from '../password-policy.service.js';
import {
  REGISTRATION_CODES,
  RegistrationPolicy,
  type RegistrationRefusal,
  RegistrationRefusedError,
} from '../registration-policy.js';
import { RegisterRepository } from './register.repository.js';

/** The same answer for every address, registered or not. */
function refused(reason: RegistrationRefusal) {
  return apiError(403, REGISTRATION_CODES[reason]);
}

@Injectable()
export class RegisterService {
  private readonly logger = new Logger('Register');

  constructor(
    private readonly repository: RegisterRepository,
    private readonly passwordPolicy: PasswordPolicyService,
    private readonly verification: EmailVerificationService,
    private readonly policy: RegistrationPolicy,
  ) {}

  /**
   * `locale` is the language the person registered in (the request's, UL-451); it becomes the
   * account's saved language.
   */
  async register(
    { name, email, password, consent, inviteToken }: RegisterRequest,
    locale: Locale = DEFAULT_LOCALE,
    context: { ip: string; acceptLanguage?: string } = { ip: '' },
  ): Promise<RegisterResponse> {
    // First: a refused registration costs no breach check and no hash (UL-962).
    const decision = await this.policy.allow({
      email,
      inviteTokenHash: inviteToken === undefined ? undefined : hashInviteToken(inviteToken),
    });
    if (!decision.ok) throw refused(decision.reason);

    await this.passwordPolicy.validate(password);

    const passwordHash = await hash(password, { type: argon2id });
    const user = await this.repository
      .create(name, decision.permit, passwordHash, locale, consent)
      .catch((error: unknown) => {
        // The mode, the lists or the invitation changed while the password was hashed.
        throw error instanceof RegistrationRefusedError ? refused(error.reason) : error;
      });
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
