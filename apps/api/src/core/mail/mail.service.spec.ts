import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DisabledMailTransport } from './log.transport.js';
import { MailService } from './mail.service.js';
import { MailDeliveryError, type MailTransport } from './mail.types.js';

const message = { to: 'ada@example.com', subject: 'Code 123456', text: 'secret', html: 'secret' };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MailService', () => {
  it('logs a sent letter by kind and transport only', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const transport: MailTransport = { name: 'smtp', send: vi.fn().mockResolvedValue(undefined) };
    await expect(new MailService(transport).send('sign-in-link', message)).resolves.toBe(true);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toMatch(/^Mail sent kind=sign-in-link transport=smtp ms=\d+$/);
  });

  it('never throws and logs the failure reason without the letter', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const transport: MailTransport = {
      name: 'resend',
      send: vi.fn().mockRejectedValue(new MailDeliveryError('resend', 'status 403 forbidden')),
    };
    await expect(new MailService(transport).send('sign-in-link', message)).resolves.toBe(false);
    expect(String(warn.mock.calls[0]?.[0])).toBe(
      'Mail failed kind=sign-in-link transport=resend reason=status 403 forbidden',
    );
  });

  it('is disabled with the disabled transport', () => {
    expect(new MailService(new DisabledMailTransport()).enabled).toBe(false);
  });

  it('delivers only through a real transport, never through log or disabled', () => {
    const named = (name: MailTransport['name']): MailTransport => ({ name, send: vi.fn() });
    expect(new MailService(named('resend')).delivers).toBe(true);
    expect(new MailService(named('smtp')).delivers).toBe(true);
    expect(new MailService(named('log')).delivers).toBe(false);
    expect(new MailService(named('log')).enabled).toBe(true);
    expect(new MailService(new DisabledMailTransport()).delivers).toBe(false);
  });
});
