import { BadRequestException, Injectable } from '@nestjs/common';
import { errorMessage, fieldConflictIssue, type ValidationErrorResponse } from '@app/contracts';
import { SettingsService } from '../../core/settings/settings.service.js';
import { PasswordBreachService } from './register/password-breach.service.js';

/** The registration password rules, shared with password reset (UL-754). */
@Injectable()
export class PasswordPolicyService {
  constructor(
    private readonly passwordBreach: PasswordBreachService,
    private readonly settings: SettingsService,
  ) {}

  /** Throws BadRequestException with validation.failed issues on password. */
  async validate(password: string): Promise<void> {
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
  }
}
