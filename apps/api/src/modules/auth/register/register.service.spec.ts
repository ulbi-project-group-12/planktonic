import { createHash } from 'node:crypto';
import { ConflictException, type HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RegisterConflictResponseSchema, type RegisterRequest } from '@app/contracts';
import { verify } from 'argon2';
import { describe, expect, it, vi } from 'vitest';
import { settingsStub } from '../../../core/settings/settings.testing.js';
import { EmailVerificationService } from '../email-verification/email-verification.service.js';
import { PasswordPolicyService } from '../password-policy.service.js';
import { RegistrationPolicy, RegistrationRefusedError } from '../registration-policy.js';
import { RegisterRepository } from './register.repository.js';
import { RegisterService } from './register.service.js';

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
  const hasLiveInvite = vi.fn<RegisterRepository['hasLiveInvite']>().mockResolvedValue(false);
  const repository = { create, hasLiveInvite };
  const validate = vi.fn<PasswordPolicyService['validate']>().mockResolvedValue();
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
      RegisterService,
      { provide: RegisterRepository, useValue: repository },
      { provide: PasswordPolicyService, useValue: { validate } },
      { provide: EmailVerificationService, useValue: verificationService },
      {
        provide: RegistrationPolicy,
        useValue: new RegistrationPolicy(settingsStub(settings), repository as never),
      },
    ],
  }).compile();
  return {
    service: moduleRef.get(RegisterService),
    create,
    hasLiveInvite,
    validate,
    issueFirstLetter,
  };
}

describe('RegisterService.register', () => {
  it('validates the password through the shared policy before hashing', async () => {
    const { service, create, validate } = await setup();
    create.mockImplementation((_name, _email, passwordHash) =>
      Promise.resolve({ ...user, password: request.password, passwordHash }),
    );

    await expect(service.register(request)).resolves.toEqual(user);
    expect(validate).toHaveBeenCalledExactlyOnceWith(request.password);
  });

  it('creates nothing when the password policy rejects', async () => {
    const { service, create, validate } = await setup();
    validate.mockRejectedValue(new Error('policy failure'));

    await expect(service.register(request)).rejects.toThrow('policy failure');
    expect(create).not.toHaveBeenCalled();
  });

  it('stores an Argon2id hash and returns only public user fields', async () => {
    const { service, create } = await setup();
    create.mockImplementation((_name, _email, passwordHash) =>
      Promise.resolve({ ...user, password: request.password, passwordHash }),
    );

    await expect(service.register(request, 'ru')).resolves.toEqual(user);
    expect(create).toHaveBeenCalledTimes(1);
    const [name, permit, passwordHash, locale] = create.mock.calls[0]!;
    expect(locale).toBe('ru');
    expect(name).toBe(request.name);
    expect(permit.email).toBe(request.email);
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

describe('RegisterService.register under the registration settings (UL-962)', () => {
  const answer = async (promise: Promise<unknown>) => {
    const error = (await promise.catch((caught: unknown) => caught)) as HttpException;
    return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
  };

  it('refuses before the password policy and the insert', async () => {
    const { service, create, validate } = await setup({}, { 'access.registration_mode': 'closed' });
    expect(await answer(service.register(request))).toEqual({
      status: 403,
      code: 'auth.registration_closed',
    });
    expect(validate).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('asks for the invitation by its hash, never by the token', async () => {
    const { service, create, hasLiveInvite } = await setup(
      {},
      { 'access.registration_mode': 'invite_only' },
    );
    hasLiveInvite.mockResolvedValue(true);
    create.mockResolvedValue(user);
    await expect(service.register({ ...request, inviteToken: 'the-token' })).resolves.toEqual(user);
    expect(hasLiveInvite).toHaveBeenCalledExactlyOnceWith(
      createHash('sha256').update('the-token').digest('hex'),
    );
  });

  it('answers the same when the rules change while the password is hashed', async () => {
    const { service, create } = await setup();
    create.mockRejectedValue(new RegistrationRefusedError('registration_closed'));
    expect(await answer(service.register(request))).toEqual({
      status: 403,
      code: 'auth.registration_closed',
    });
  });
});
