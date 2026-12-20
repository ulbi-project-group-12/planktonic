import { Test } from '@nestjs/testing';
import { expect, it } from 'vitest';
import { API_PREFIX } from '../../../app.setup.js';
import { createOpenApiDocument } from '../../../core/openapi/swagger.setup.js';
import { SettingsTestingModule } from '../../../core/settings/settings.testing.js';
import { AppleAccountRepository } from '../apple/apple.repository.js';
import { AuthModule } from '../auth.module.js';
import { AuthRepository } from '../auth.repository.js';
import { EmailLinkRepository } from '../email-link/email-link.repository.js';
import { EmailVerificationRepository } from '../email-verification/email-verification.repository.js';
import { GithubOAuthRepository } from '../github/github.repository.js';
import { GoogleAccountRepository } from '../google/google.repository.js';
import { LoginRepository } from '../login/login.repository.js';
import { PasskeyRepository } from '../passkey/passkey.repository.js';
import { ReauthRepository } from '../reauth/reauth.repository.js';
import { RegisterRepository } from '../register/register.repository.js';
import { SessionRepository } from '../session/session.repository.js';
import { TwoFactorRepository } from '../two-factor/two-factor.repository.js';
import { TwoFactorRecoveryRepository } from '../two-factor/two-factor-recovery.repository.js';
import { PasswordResetRepository } from './password-reset.repository.js';

it('documents the password reset request and confirm responses', async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AuthModule, SettingsTestingModule] })
    .overrideProvider(RegisterRepository)
    .useValue({})
    .overrideProvider(LoginRepository)
    .useValue({})
    .overrideProvider(AuthRepository)
    .useValue({})
    .overrideProvider(SessionRepository)
    .useValue({})
    .overrideProvider(EmailLinkRepository)
    .useValue({})
    .overrideProvider(EmailVerificationRepository)
    .useValue({})
    .overrideProvider(GithubOAuthRepository)
    .useValue({})
    .overrideProvider(GoogleAccountRepository)
    .useValue({})
    .overrideProvider(AppleAccountRepository)
    .useValue({})
    .overrideProvider(TwoFactorRepository)
    .useValue({})
    .overrideProvider(TwoFactorRecoveryRepository)
    .useValue({})
    .overrideProvider(ReauthRepository)
    .useValue({})
    .overrideProvider(PasskeyRepository)
    .useValue({})
    .overrideProvider(PasswordResetRepository)
    .useValue({})
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  try {
    app.setGlobalPrefix(API_PREFIX);
    const document = createOpenApiDocument(app);

    const request = document.paths['/api/auth/password-reset/request']?.post;
    expect(request).toMatchObject({ operationId: 'Auth_requestPasswordReset' });
    expect(Object.keys(request?.responses ?? {}).sort()).toEqual(['202', '400', '429', '503']);

    const confirm = document.paths['/api/auth/password-reset/confirm']?.post;
    expect(confirm).toMatchObject({ operationId: 'Auth_confirmPasswordReset' });
    expect(Object.keys(confirm?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '410',
      '429',
      '503',
    ]);

    // Named components: without a name, generators call the model after whichever operation with
    // this shape sorts first, and a new route renames it in the native apps (UL-811).
    const verifyEmail = document.paths['/api/auth/verify-email']?.post;
    for (const [operation, name] of [
      [confirm, 'PasswordResetConfirmResponse'],
      [verifyEmail, 'EmailVerificationConfirmResponse'],
    ] as const) {
      expect(operation?.responses['200']).toMatchObject({
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } },
      });
    }

    const confirmSchema = confirm?.requestBody as
      { content?: { 'application/json'?: { schema?: object } } } | undefined;
    expect(confirmSchema?.content?.['application/json']?.schema).toMatchObject({
      required: ['token', 'password', 'confirmPassword'],
      properties: {
        token: { writeOnly: true },
        password: { writeOnly: true, minLength: 15, maxLength: 128 },
        confirmPassword: { writeOnly: true },
      },
    });
  } finally {
    await app.close();
  }
});
