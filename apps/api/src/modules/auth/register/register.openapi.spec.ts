import { Test } from '@nestjs/testing';
import { expect, it } from 'vitest';
import { API_PREFIX } from '../../../app.setup.js';
import { createOpenApiDocument } from '../../../core/openapi/swagger.setup.js';
import { AuthModule } from '../auth.module.js';
import { AuthRepository } from '../auth.repository.js';
import { LoginRepository } from '../login/login.repository.js';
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
import { RegisterRepository } from './register.repository.js';
import { SettingsTestingModule } from '../../../core/settings/settings.testing.js';

it('documents the registration request and current responses', async () => {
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
    const register = document.paths['/api/auth/register']?.post;

    expect(register).toMatchObject({
      summary: 'Register a user',
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['name', 'email', 'password', 'confirmPassword'],
              properties: {
                name: { type: 'string', minLength: 2, maxLength: 15, example: 'Ada' },
                email: {
                  type: 'string',
                  maxLength: 254,
                  format: 'email',
                  example: 'ada@example.com',
                },
                password: {
                  type: 'string',
                  minLength: 15,
                  maxLength: 128,
                  format: 'password',
                  writeOnly: true,
                  example: 'example-passphrase',
                },
                confirmPassword: {
                  type: 'string',
                  format: 'password',
                  writeOnly: true,
                  description: 'Must exactly match password.',
                  example: 'example-passphrase',
                },
              },
            },
          },
        },
      },
      responses: {
        201: {
          content: {
            'application/json': { schema: { required: ['id', 'name', 'email'] } },
          },
        },
        400: {
          content: {
            'application/json': {
              schema: { required: ['statusCode', 'code', 'message', 'issues'] },
            },
          },
        },
        409: {
          content: {
            'application/json': {
              schema: { required: ['statusCode', 'code', 'message', 'issues'] },
            },
          },
        },
      },
    });
    expect(Object.keys(register?.responses ?? {}).sort()).toEqual([
      '201',
      '400',
      '403',
      '409',
      '503',
    ]);
  } finally {
    await app.close();
  }
});
