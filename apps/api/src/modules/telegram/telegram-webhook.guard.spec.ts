import { type ExecutionContext, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../core/config/env.js';
import { TelegramWebhookGuard } from './telegram-webhook.guard.js';

const SECRET = 'guard-spec-fake-webhook-secret-0123456789abcdef';

function guard(secret: string | undefined): TelegramWebhookGuard {
  const config = {
    get: () => secret,
  } as unknown as ConfigService<Env, true>;
  return new TelegramWebhookGuard(config);
}

function context(headers: Record<string, string | string[] | undefined>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
  } as unknown as ExecutionContext;
}

describe('TelegramWebhookGuard', () => {
  it.each([undefined, '', '   '])('answers 404 while no secret is configured (%j)', (secret) => {
    expect(() =>
      guard(secret).canActivate(context({ 'x-telegram-bot-api-secret-token': SECRET })),
    ).toThrow(NotFoundException);
  });

  it('lets the exact secret through', () => {
    expect(guard(SECRET).canActivate(context({ 'x-telegram-bot-api-secret-token': SECRET }))).toBe(
      true,
    );
  });

  it.each([
    ['no header', undefined],
    ['a wrong secret', 'x'.repeat(SECRET.length)],
    ['the secret twice', [SECRET, SECRET]],
  ])('answers 401 for %s', (_name, header) => {
    expect(() =>
      guard(SECRET).canActivate(context({ 'x-telegram-bot-api-secret-token': header })),
    ).toThrow(UnauthorizedException);
  });
});
