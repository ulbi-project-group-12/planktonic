import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import {
  errorMessage,
  fieldConflictIssue,
  type RegisterConflictResponse,
  type RegisterRequest,
  type RegisterResponse,
  type ValidationErrorResponse,
} from '@app/contracts';
import { argon2id, hash } from 'argon2';
import { PasswordBreachService } from './password-breach.service.js';
import { RegisterRepository } from './register.repository.js';

@Injectable()
export class RegisterService {
  constructor(
    private readonly repository: RegisterRepository,
    private readonly passwordBreach: PasswordBreachService,
  ) {}

  async register({ name, email, password }: RegisterRequest): Promise<RegisterResponse> {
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
    const user = await this.repository.create(name, email, passwordHash);
    if (user === null) {
      const response: RegisterConflictResponse = {
        statusCode: 409,
        code: 'auth.email_taken',
        message: errorMessage('auth.email_taken'),
        issues: [fieldConflictIssue('email', 'auth.email_taken')],
      };
      throw new ConflictException(response);
    }
    return { id: user.id, name: user.name, email: user.email };
  }
}
