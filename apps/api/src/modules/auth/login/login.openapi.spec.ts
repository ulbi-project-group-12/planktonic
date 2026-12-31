import { Test } from '@nestjs/testing';
import { expect, it } from 'vitest';
import { API_PREFIX } from '../../../app.setup.js';
import { createOpenApiDocument } from '../../../core/openapi/swagger.setup.js';
import { AuthModule } from '../auth.module.js';
import { AuthRepository } from '../auth.repository.js';
import { RegisterRepository } from '../register/register.repository.js';
import { SessionRepository } from '../session/session.repository.js';
import { EmailLinkRepository } from '../email-link/email-link.repository.js';
import { EmailVerificationRepository } from '../email-verification/email-verification.repository.js';
import { GithubOAuthRepository } from '../github/github.repository.js';
import { GoogleAccountRepository } from '../google/google.repository.js';
import { AppleAccountRepository } from '../apple/apple.repository.js';
import { TwoFactorRepository } from '../two-factor/two-factor.repository.js';
import { TwoFactorRecoveryRepository } from '../two-factor/two-factor-recovery.repository.js';
import { PasskeyRepository } from '../passkey/passkey.repository.js';
import { PasswordResetRepository } from '../password-reset/password-reset.repository.js';
import { ReauthRepository } from '../reauth/reauth.repository.js';
import { LoginRepository } from './login.repository.js';
import { SettingsTestingModule } from '../../../core/settings/settings.testing.js';

it('documents the login request and responses', async () => {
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
    const login = createOpenApiDocument(app).paths['/api/auth/login']?.post;

    expect(login).toMatchObject({
      operationId: 'Auth_login',
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              required: ['email', 'password'],
              properties: {
                email: { type: 'string', format: 'email' },
                password: { type: 'string', writeOnly: true },
              },
            },
          },
        },
      },
      responses: {
        200: {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/TokenPair' },
            },
          },
        },
        400: {
          content: {
            'application/json': {
              schema: { required: ['statusCode', 'code', 'message', 'issues'] },
            },
          },
        },
        401: {
          content: {
            'application/json': { schema: { required: ['statusCode', 'message', 'error'] } },
          },
        },
        429: {
          content: {
            'application/json': {
              schema: { required: ['statusCode', 'code', 'message', 'retryAfterSeconds'] },
            },
          },
        },
        503: {
          content: {
            'application/json': { schema: { required: ['statusCode', 'message', 'error'] } },
          },
        },
      },
    });
    expect(Object.keys(login?.responses ?? {}).sort()).toEqual([
      '200',
      '400',
      '401',
      '403',
      '429',
      '503',
    ]);
  } finally {
    await app.close();
  }
});
