import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RegisterConflictResponseSchema, type RegisterRequest } from '@app/contracts';
import { verify } from 'argon2';
import { describe, expect, it, vi } from 'vitest';
import { EmailVerificationService } from '../email-verification/email-verification.service.js';
import { PasswordBreachService } from './password-breach.service.js';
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

type VerificationMock = Pick<
  EmailVerificationService,
  'mailEnabled' | 'prepare' | 'sendLetter' | 'consumeInitialLetter' | 'refundInitialLetter'
>;

async function setup(verification: Partial<VerificationMock> = {}) {
  const create = vi.fn<RegisterRepository['create']>();
  const isBlocked = vi.fn<PasswordBreachService['isBlocked']>().mockResolvedValue(false);
  const sendLetter = vi.fn<EmailVerificationService['sendLetter']>().mockResolvedValue();
  const consumeInitialLetter = vi
    .fn<EmailVerificationService['consumeInitialLetter']>()
    .mockResolvedValue(true);
  const refundInitialLetter = vi
    .fn<EmailVerificationService['refundInitialLetter']>()
    .mockResolvedValue();
  const prepare = vi.fn<EmailVerificationService['prepare']>().mockReturnValue({
    id: '019a8f00-0000-7000-8000-000000000006',
    token: 'token',
    tokenHash: 'token-hash',
    expiresAt: new Date('2026-01-02T00:00:00Z'),
  });
  const verificationService: VerificationMock = {
    mailEnabled: false,
    prepare,
    sendLetter,
    consumeInitialLetter,
    refundInitialLetter,
    ...verification,
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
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
    prepare,
    sendLetter,
    consumeInitialLetter,
    refundInitialLetter,
  };
}

describe('RegisterService.register', () => {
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

  it('refunds the first letter quota of a conflicted registration', async () => {
    const { service, create, consumeInitialLetter, refundInitialLetter } = await setup({
      mailEnabled: true,
    });
    create.mockResolvedValue(null);

    await expect(service.register(request, 'en', { ip: '127.0.0.1' })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(consumeInitialLetter).toHaveBeenCalledWith('127.0.0.1');
    expect(refundInitialLetter).toHaveBeenCalledExactlyOnceWith('127.0.0.1');
  });

  it('refunds nothing when the conflicted registration never got a quota slot', async () => {
    const { service, create, consumeInitialLetter, refundInitialLetter } = await setup({
      mailEnabled: true,
    });
    consumeInitialLetter.mockResolvedValue(false);
    create.mockResolvedValue(null);

    await expect(service.register(request, 'en', { ip: '127.0.0.1' })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(refundInitialLetter).not.toHaveBeenCalled();
  });

  it('stores the first confirmation token with the account and sends its letter', async () => {
    const { service, create, prepare, sendLetter } = await setup({ mailEnabled: true });
    create.mockResolvedValue(user);

    await expect(
      service.register(request, 'ru', { ip: '127.0.0.1', acceptLanguage: 'ru-RU' }),
    ).resolves.toEqual(user);
    expect(prepare).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]?.[4]).toEqual({
      id: '019a8f00-0000-7000-8000-000000000006',
      tokenHash: 'token-hash',
      requestIp: '127.0.0.1',
      expiresAt: new Date('2026-01-02T00:00:00Z'),
    });
    // The letter goes out after the answer, so flush the fire-and-forget promise chain.
    await vi.waitFor(() => {
      expect(sendLetter).toHaveBeenCalledOnce();
    });
    expect(sendLetter.mock.calls[0]?.[0]).toEqual({ id: user.id, email: user.email, locale: 'ru' });
    // The token itself never reaches the repository call.
    expect(create.mock.calls[0]?.[4]).not.toHaveProperty('token');
  });

  it('stores no token when mail is off', async () => {
    const { service, create, prepare, consumeInitialLetter } = await setup({ mailEnabled: false });
    create.mockResolvedValue(user);

    await service.register(request);
    expect(consumeInitialLetter).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(create.mock.calls[0]?.[4]).toBeNull();
  });

  it('creates the account without a first token when the client letter quota is spent', async () => {
    const { service, create, prepare, sendLetter, consumeInitialLetter } = await setup({
      mailEnabled: true,
    });
    consumeInitialLetter.mockResolvedValue(false);
    create.mockResolvedValue(user);

    await expect(service.register(request, 'en', { ip: '127.0.0.1' })).resolves.toEqual(user);
    expect(consumeInitialLetter).toHaveBeenCalledWith('127.0.0.1');
    expect(prepare).not.toHaveBeenCalled();
    expect(create.mock.calls[0]?.[4]).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sendLetter).not.toHaveBeenCalled();
  });

  it('propagates unexpected repository errors', async () => {
    const { service, create } = await setup();
    const failure = new Error('connection lost');
    create.mockRejectedValue(failure);

    await expect(service.register(request)).rejects.toBe(failure);
  });
});
