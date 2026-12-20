import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { SettingsService } from '../../core/settings/settings.service.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { PasswordPolicyService } from './password-policy.service.js';
import { PasswordBreachService } from './register/password-breach.service.js';

async function setup(settings: Parameters<typeof settingsStub>[0] = {}) {
  const isBlocked = vi.fn<PasswordBreachService['isBlocked']>().mockResolvedValue(false);
  const moduleRef = await Test.createTestingModule({
    providers: [
      { provide: SettingsService, useValue: settingsStub(settings) },
      PasswordPolicyService,
      { provide: PasswordBreachService, useValue: { isBlocked } },
    ],
  }).compile();
  return { policy: moduleRef.get(PasswordPolicyService), isBlocked };
}

describe('PasswordPolicyService.validate', () => {
  it('enforces a raised password minimum from the settings, counting code points', async () => {
    const { policy, isBlocked } = await setup({ 'security.password_min_length': 40 });
    const error: unknown = await policy
      .validate('example-passphrase')
      .catch((cause: unknown) => cause);
    if (!(error instanceof BadRequestException)) throw error;
    expect(error.getResponse()).toMatchObject({
      issues: [{ path: 'password', code: 'auth.password_too_short', params: { minimum: 40 } }],
    });
    expect(isBlocked).not.toHaveBeenCalled();

    const astral = '😀'.repeat(39);
    const again: unknown = await policy.validate(astral).catch((cause: unknown) => cause);
    expect(again).toBeInstanceOf(BadRequestException);

    await expect(policy.validate('😀'.repeat(40))).resolves.toBeUndefined();
  });

  it('skips the breach check when the setting turns it off', async () => {
    const { policy, isBlocked } = await setup({ 'security.password_breach_check': false });
    isBlocked.mockResolvedValue(true);
    await expect(policy.validate('example-passphrase')).resolves.toBeUndefined();
    expect(isBlocked).not.toHaveBeenCalled();
  });

  it('rejects a blocked password on its field', async () => {
    const { policy, isBlocked } = await setup();
    isBlocked.mockResolvedValue(true);

    const error: unknown = await policy
      .validate('example-passphrase')
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(BadRequestException);
    if (!(error instanceof BadRequestException)) throw error;
    expect(error.getResponse()).toMatchObject({
      statusCode: 400,
      issues: [
        {
          path: 'password',
          code: 'auth.password_compromised',
          message:
            'This password is too common or has appeared in a data breach. Choose another one.',
        },
      ],
    });
    expect(isBlocked).toHaveBeenCalledWith('example-passphrase');
  });

  it('resolves for a valid unique passphrase', async () => {
    const { policy, isBlocked } = await setup();
    await expect(policy.validate('a unique valid passphrase')).resolves.toBeUndefined();
    expect(isBlocked).toHaveBeenCalledWith('a unique valid passphrase');
  });
});
