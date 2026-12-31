import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { beforeEach, expect, it, vi } from 'vitest';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { AccountLetterProcessor } from './account-letter.processor.js';
import { AccountLetterService } from './account-letter.service.js';

const payload = {
  userId: '01936b2e-0000-7000-8000-000000000001',
  auditId: '01936b2e-0000-7000-8000-000000000020',
};
const REASON = 'Spam in public channels';
const EMAIL = 'ada@example.com';
const AT = '2026-12-31T06:00:00.000Z';
const ban = { action: 'admin.user.ban', reason: REASON, after: { deactivatedAt: AT } };
const unban = { action: 'admin.user.unban', reason: REASON, after: { deactivatedAt: null } };

let logged: () => string;

function setup(
  change: { action: string; reason: string; after: unknown } | null,
  deactivatedAt: string | null,
  { enabled = true, accepted = true } = {},
) {
  const user = {
    email: EMAIL,
    locale: 'en',
    deactivatedAt: deactivatedAt === null ? null : new Date(deactivatedAt),
  };
  const repository = {
    findUser: vi.fn(() => Promise.resolve(user)),
    findChange: vi.fn(() => Promise.resolve(change)),
  };
  const mail = { enabled, send: vi.fn(() => Promise.resolve(accepted)) };
  const service = new AccountLetterService(repository as never, mail as never, settingsStub());
  return { service, repository, mail };
}

beforeEach(() => {
  const spies = (['log', 'warn'] as const).map((level) =>
    vi.spyOn(Logger.prototype, level).mockReset().mockReturnValue(undefined),
  );
  logged = () => JSON.stringify(spies.map((spy) => spy.mock.calls));
});

it('writes about the ban that holds, with its reason and a key that never changes', async () => {
  const { service, repository, mail } = setup(ban, AT);
  await service.deliver(payload);
  await service.deliver(payload);
  expect(repository.findChange).toHaveBeenCalledWith(payload.auditId, payload.userId);
  expect(mail.send).toHaveBeenCalledTimes(2);
  for (const n of [1, 2]) {
    expect(mail.send).toHaveBeenNthCalledWith(
      n,
      'account-blocked',
      expect.objectContaining({
        to: EMAIL,
        text: expect.stringContaining(REASON) as string,
        idempotencyKey: `account-blocked/${payload.auditId}`,
      }),
    );
  }
});

it('writes about an unban without the reason', async () => {
  const { service, mail } = setup(unban, null);
  await service.deliver(payload);
  expect(mail.send).toHaveBeenCalledExactlyOnceWith(
    'account-unblocked',
    expect.objectContaining({ idempotencyKey: `account-unblocked/${payload.auditId}` }),
  );
  expect(JSON.stringify(mail.send.mock.calls)).not.toContain(REASON);
});

it.each([
  ['a ban letter after an unban', ban, null],
  ['the letter of an earlier ban after a new one', ban, '2026-12-31T07:00:00.000Z'],
  ['an unban letter after a new ban', unban, AT],
  ['a letter without its journal row', null, AT],
])('skips %s and is done', async (_name, change, deactivatedAt) => {
  const { service, mail } = setup(change, deactivatedAt);
  await expect(service.deliver(payload)).resolves.toBeUndefined();
  expect(mail.send).not.toHaveBeenCalled();
  expect(logged()).not.toMatch(/Spam|ada@/);
});

it('is done without a retry while mail is off', async () => {
  const { service, repository, mail } = setup(ban, AT, { enabled: false });
  await expect(service.deliver(payload)).resolves.toBeUndefined();
  expect(repository.findUser).not.toHaveBeenCalled();
  expect(mail.send).not.toHaveBeenCalled();
});

it('fails the job when the letter was not accepted, naming only the audit id', async () => {
  const { service } = setup(ban, AT, { accepted: false });
  await expect(service.deliver(payload)).rejects.toThrow(
    `Account letter was not accepted audit=${payload.auditId}`,
  );
});

it('passes the job on, and refuses one without the two ids', async () => {
  const deliver = vi.fn().mockResolvedValue(undefined);
  const processor = new AccountLetterProcessor({ deliver } as never);
  await processor.process({ data: payload } as Job);
  expect(deliver).toHaveBeenCalledExactlyOnceWith(payload);
  await expect(processor.process({ data: { userId: 'x' } } as Job)).rejects.toThrow();
  expect(deliver).toHaveBeenCalledOnce();
});
