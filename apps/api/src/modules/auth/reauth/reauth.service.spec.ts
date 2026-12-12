import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../core/config/env.js';
import type { MailService } from '../../../core/mail/mail.service.js';
import type { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import type { SettingsService } from '../../../core/settings/settings.service.js';
import type { SessionIssuer } from '../session/session-issuer.js';
import type { ReauthRepository } from './reauth.repository.js';
import { ReauthService } from './reauth.service.js';

function service(mailEnabled: boolean) {
  const limiter = { consume: vi.fn().mockResolvedValue({ allowed: true }) };
  const repository = {
    findAccount: vi
      .fn()
      .mockResolvedValue({ email: 'a@example.com', locale: 'en', passwordHash: '!' }),
    storeCode: vi.fn().mockResolvedValue(true),
  };
  const reauth = new ReauthService(
    repository as unknown as ReauthRepository,
    limiter as unknown as RateLimiter,
    {} as SessionIssuer,
    { enabled: mailEnabled, send: vi.fn() } as unknown as MailService,
    {} as SettingsService,
    {} as ConfigService<Env, true>,
  );
  return { reauth, limiter, repository };
}

describe('ReauthService.sendCode', () => {
  it('answers 503 without a mail transport, before a send is counted or a code stored', async () => {
    const { reauth, limiter, repository } = service(false);
    const caller = { userId: 'u', sessionId: 's', request: {} };
    const refusal = await reauth.sendCode(caller).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(HttpException);
    expect((refusal as HttpException).getStatus()).toBe(503);
    expect((refusal as HttpException).getResponse()).toMatchObject({
      code: 'auth.reauth_code_unavailable',
    });
    expect(limiter.consume).not.toHaveBeenCalled();
    expect(repository.storeCode).not.toHaveBeenCalled();
  });
});
