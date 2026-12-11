import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RegisterConflictResponseSchema, type RegisterRequest } from '@app/contracts';
import { verify } from 'argon2';
import { describe, expect, it, vi } from 'vitest';
import { EmailVerificationService } from '../email-verification/email-verification.service.js';
import { PasswordBreachService } from './password-breach.service.js';
import { RegisterRepository } from './register.repository.js';
import { RegisterService } from './register.service.js';
import { SettingsService } from '../../../core/settings/settings.service.js';
import { settingsStub } from '../../../core/settings/settings.testing.js';

const request: RegisterRequest = {
  name: 'Ada',
  email: 'ada@example.com',
  password: 'example-passphrase',
  confirmPassword: 'example-passphrase',
};
const user = {
  id: '019a8f00-0000-7000-8000-000000000004',
  name: request.name,
  email: request.email,
};

type VerificationMock = Pick<EmailVerificationService, 'mailEnabled' | 'issueFirstLetter'>;

async function setup(
  verification: Partial<VerificationMock> = {},
  settings: Parameters<typeof settingsStub>[0] = {},
) {
  const create = vi.fn<RegisterRepository['create']>();
  const isBlocked = vi.fn<PasswordBreachService['isBlocked']>().mockResolvedValue(false);
  const issueFirstLetter = vi
    .fn<EmailVerificationService['issueFirstLetter']>()
    .mockResolvedValue();
  const verificationService: VerificationMock = {
    mailEnabled: false,
    issueFirstLetter,
    ...verification,
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
      { provide: SettingsService, useValue: settingsStub(settings) },
      RegisterService,
      { provide: RegisterRepository, useValue: { create } },
      { provide: PasswordBreachService, useValue: { isBlocked } },
      { provide: EmailVerificationService, useValue: verificationService },
    ],
  }).compile();
  return {
    service: moduleRef.get(RegisterService),
    create,
    isBlocked,
    issueFirstLetter,
  };
}

describe('RegisterService.register', () => {
  it('enforces a raised password minimum from the settings, counting code points', async () => {
    const { service, create, isBlocked } = await setup({}, { 'security.password_min_length': 40 });
    const error: unknown = await service.register(request).catch((cause: unknown) => cause);
    if (!(error instanceof BadRequestException)) throw error;
    expect(error.getResponse()).toMatchObject({
      issues: [{ path: 'password', code: 'auth.password_too_short', params: { minimum: 40 } }],
    });
    expect(isBlocked).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();

    const astral = '😀'.repeat(39);
    const again: unknown = await service
      .register({ ...request, password: astral, confirmPassword: astral })
      .catch((cause: unknown) => cause);
    expect(again).toBeInstanceOf(BadRequestException);
  });

  it('skips the breach check when the setting turns it off', async () => {
    const { service, create, isBlocked } = await setup(
      {},
      { 'security.password_breach_check': false },
    );
    isBlocked.mockResolvedValue(true);
    create.mockImplementation((_name, _email, passwordHash) =>
      Promise.resolve({ ...user, password: request.password, passwordHash }),
    );
    await expect(service.register(request)).resolves.toEqual(user);
    expect(isBlocked).not.toHaveBeenCalled();
  });

  it('rejects a blocked password on its field before creating the user', async () => {
    const { service, create, isBlocked } = await setup();
    isBlocked.mockResolvedValue(true);

    const error: unknown = await service.register(request).catch((cause: unknown) => cause);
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
    expect(isBlocked).toHaveBeenCalledWith(request.password);
    expect(create).not.toHaveBeenCalled();
  });

  it('stores an Argon2id hash and returns only public user fields', async () => {
    const { service, create } = await setup();
    create.mockImplementation((_name, _email, passwordHash) =>
      Promise.resolve({ ...user, password: request.password, passwordHash }),
    );

    await expect(service.register(request, 'ru')).resolves.toEqual(user);
    expect(create).toHaveBeenCalledTimes(1);
    const [name, email, passwordHash, locale] = create.mock.calls[0]!;
    expect(locale).toBe('ru');
    expect(name).toBe(request.name);
    expect(email).toBe(request.email);
    expect(passwordHash).toMatch(/^\$argon2id\$/);
    await expect(verify(passwordHash, request.password)).resolves.toBe(true);
  });

  it('returns HTTP 409 with an email issue on conflict', async () => {
    const { service, create } = await setup();
    create.mockResolvedValue(null);

    const registration = service.register(request);
    await expect(registration).rejects.toBeInstanceOf(ConflictException);
    const error = (await registration.catch((failure: unknown) => failure)) as ConflictException;
    expect(error.getStatus()).toBe(409);
    expect(RegisterConflictResponseSchema.parse(error.getResponse()).issues).toEqual([
      { path: 'email', code: 'auth.email_taken', message: 'Email is already in use' },
    ]);
  });

  it('issues the first letter of a created account with the request context', async () => {
    const { service, create, issueFirstLetter } = await setup({ mailEnabled: true });
    create.mockResolvedValue(user);

    await expect(
      service.register(request, 'ru', { ip: '127.0.0.1', acceptLanguage: 'ru-RU' }),
    ).resolves.toEqual(user);
    expect(issueFirstLetter).toHaveBeenCalledExactlyOnceWith(
      { id: user.id, email: user.email, locale: 'ru' },
      { ip: '127.0.0.1', acceptLanguage: 'ru-RU' },
    );
  });

  it('issues no first letter when mail is off', async () => {
    const { service, create, issueFirstLetter } = await setup({ mailEnabled: false });
    create.mockResolvedValue(user);

    await service.register(request);
    expect(issueFirstLetter).not.toHaveBeenCalled();
  });

  it('spends no first letter on a conflicted registration', async () => {
    const { service, create, issueFirstLetter } = await setup({ mailEnabled: true });
    create.mockResolvedValue(null);

    await expect(service.register(request, 'en', { ip: '127.0.0.1' })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(issueFirstLetter).not.toHaveBeenCalled();
  });

  it('propagates unexpected repository errors', async () => {
    const { service, create } = await setup();
    const failure = new Error('connection lost');
    create.mockRejectedValue(failure);

    await expect(service.register(request)).rejects.toBe(failure);
  });
});
