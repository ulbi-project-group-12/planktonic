import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { SettingsService } from '../../core/settings/settings.service.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import type { RegisterRepository } from './register/register.repository.js';
import {
  emailDomain,
  RegistrationPolicy,
  RegistrationRefusedError,
} from './registration-policy.js';

type Values = NonNullable<Parameters<typeof settingsStub>[0]>;

/** `values` stays live: a test changes it as an admin would. */
function setup(values: Values = {}, fresh = true) {
  const invites = {
    hasLiveInvite: vi.fn<RegisterRepository['hasLiveInvite']>().mockResolvedValue(false),
    lockLiveInvite: vi.fn<RegisterRepository['lockLiveInvite']>().mockResolvedValue(false),
  };
  const settings = Object.assign(settingsStub(values), {
    ensureFresh: () => Promise.resolve(fresh),
    isFresh: () => fresh,
  } satisfies Partial<SettingsService>);
  const policy = new RegistrationPolicy(settings, invites as unknown as RegisterRepository);
  return { policy, values, ...invites };
}

const EMAIL = 'ada@example.com';
const ask = async (values: Values, email = EMAIL) => {
  const decision = await setup(values).policy.allow({ email });
  return decision.ok ? 'ok' : decision.reason;
};

describe('the registration mode', () => {
  it('open: nobody needs an invitation, and a token is not looked up', async () => {
    const { policy, hasLiveInvite } = setup();
    expect((await policy.allow({ email: EMAIL, inviteTokenHash: 'h' })).ok).toBe(true);
    expect(hasLiveInvite).not.toHaveBeenCalled();
  });

  it('invite_only: only with a live invitation', async () => {
    const { policy, hasLiveInvite } = setup({ 'access.registration_mode': 'invite_only' });
    const refused = { ok: false, reason: 'registration_invite_required' };
    expect(await policy.allow({ email: EMAIL })).toEqual(refused);
    expect(hasLiveInvite).not.toHaveBeenCalled();
    expect(await policy.allow({ email: EMAIL, inviteTokenHash: 'h' })).toEqual(refused);
    hasLiveInvite.mockResolvedValue(true);
    expect((await policy.allow({ email: EMAIL, inviteTokenHash: 'h' })).ok).toBe(true);
    expect(hasLiveInvite).toHaveBeenCalledWith('h');
  });

  it('closed: an invitation does not help, and is not looked up', async () => {
    const { policy, hasLiveInvite } = setup({ 'access.registration_mode': 'closed' });
    expect(await policy.allow({ email: EMAIL, inviteTokenHash: 'h' })).toEqual({
      ok: false,
      reason: 'registration_closed',
    });
    expect(hasLiveInvite).not.toHaveBeenCalled();
  });

  it.each(['open', 'invite_only', 'closed'] as const)(
    'answers 503 when the settings are too old to trust (%s)',
    async (mode) => {
      const { policy } = setup({ 'access.registration_mode': mode }, false);
      const error = (await policy
        .allow({ email: EMAIL })
        .catch((caught: unknown) => caught)) as HttpException;
      expect(error.getStatus()).toBe(503);
      expect(() => policy.mode()).toThrow();
    },
  );

  it('the public options name the mode as it is', () => {
    expect(setup({ 'access.registration_mode': 'closed' }).policy.mode()).toBe('closed');
    expect(setup().policy.mode()).toBe('open');
  });
});

describe('the email domains', () => {
  const allow = (...domains: string[]): Values => ({ 'access.email_domain_allowlist': domains });
  const deny = (...domains: string[]): Values => ({ 'access.email_domain_denylist': domains });
  const no = 'email_domain_not_allowed';

  it.each<[string, Values, string, string]>([
    ['empty lists', {}, EMAIL, 'ok'],
    ['an allowed domain', allow('example.com'), EMAIL, 'ok'],
    ['another domain', allow('example.com'), 'ada@example.org', no],
    ['a denied domain', deny('example.com'), EMAIL, no],
    ['a domain that is not denied', deny('example.com'), 'ada@example.org', 'ok'],
    ['both lists: deny wins', { ...allow('example.com'), ...deny('example.com') }, EMAIL, no],
    ['upper case', deny('example.com'), 'Ada@EXAMPLE.Com', no],
    ['a subdomain is not allowed by its parent', allow('example.com'), 'a@mail.example.com', no],
    ['a subdomain is not denied by its parent', deny('example.com'), 'a@mail.example.com', 'ok'],
    ['a longer name', allow('example.com'), 'a@notexample.com', no],
    ['a final dot', deny('example.com'), 'ada@example.com.', no],
    [
      'an IDN domain',
      deny('xn--e1afmkfd.xn--p1ai'),
      'ada@\u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444',
      no,
    ],
    ['its punycode in capitals', allow('xn--e1afmkfd.xn--p1ai'), 'a@XN--E1AFMKFD.xn--p1ai', 'ok'],
    ['full-width letters', deny('example.com'), 'ada@\uff45xample.com', no],
    ['several @: the last one counts', allow('example.com'), '"a@example.com"@evil.test', no],
    ['no domain while a list is set', deny('example.com'), 'ada@', no],
    ['no @ while a list is set', allow('example.com'), 'example.com', no],
  ])('%s', async (_name, values, email, expected) => {
    expect(await ask(values, email)).toBe(expected);
  });

  it('apply to an invited person too, after the invitation', async () => {
    const { policy, hasLiveInvite } = setup({
      'access.registration_mode': 'invite_only',
      ...deny('example.com'),
    });
    const input = { email: EMAIL, inviteTokenHash: 'h' };
    expect(await policy.allow(input)).toMatchObject({ reason: 'registration_invite_required' });
    hasLiveInvite.mockResolvedValue(true);
    expect(await policy.allow(input)).toMatchObject({ reason: no });
  });

  it('reads the domain of an address', () => {
    expect(emailDomain(' a@Example.COM. ')).toBe('example.com');
  });
});

describe('the permit, asked again in the transaction', () => {
  async function permitted(values: Values, inviteTokenHash?: string) {
    const context = setup(values);
    context.hasLiveInvite.mockResolvedValue(true);
    const decision = await context.policy.allow({ email: EMAIL, inviteTokenHash });
    if (!decision.ok) throw new Error(decision.reason);
    return { ...context, permit: decision.permit };
  }
  const tx = {} as never;

  it('carries the address that was checked', async () => {
    const { permit } = await permitted({});
    expect(permit.email).toBe(EMAIL);
    await expect(permit.confirm(tx)).resolves.toBeUndefined();
  });

  it('refuses when registration closed meanwhile', async () => {
    const { permit, values } = await permitted({});
    values['access.registration_mode'] = 'closed';
    await expect(permit.confirm(tx)).rejects.toEqual(
      new RegistrationRefusedError('registration_closed'),
    );
  });

  it('refuses when the domain was denied meanwhile', async () => {
    const { permit, values } = await permitted({});
    values['access.email_domain_denylist'] = ['example.com'];
    await expect(permit.confirm(tx)).rejects.toMatchObject({ reason: 'email_domain_not_allowed' });
  });

  it('reads the invitation again under a lock', async () => {
    const { permit, lockLiveInvite } = await permitted(
      { 'access.registration_mode': 'invite_only' },
      'h',
    );
    await expect(permit.confirm(tx)).rejects.toMatchObject({
      reason: 'registration_invite_required',
    });
    expect(lockLiveInvite).toHaveBeenCalledExactlyOnceWith(tx, 'h');
    lockLiveInvite.mockResolvedValue(true);
    await expect(permit.confirm(tx)).resolves.toBeUndefined();
  });
});

/**
 * Every place of the product that inserts a user asks the policy. A new one fails here: take a
 * `RegistrationPermit`, call its `confirm(tx)` first in the transaction, and add the file.
 */
describe('the places that create an account', () => {
  const SRC = fileURLToPath(new URL('../../', import.meta.url));
  // The relations of the schema that lead to a user: `data: { createdBy: { create: … } }` is one too.
  const SCHEMA = fileURLToPath(new URL('../../../prisma/schema/', import.meta.url));
  const relations = new Set(
    readdirSync(SCHEMA).flatMap((file) =>
      [
        ...readFileSync(join(SCHEMA, file), 'utf8').matchAll(/^\s+(\w+)\s+User(?:\?|\[\])?\s/gm),
      ].map(([, name]) => name!),
    ),
  );
  const INSERT = new RegExp(
    [
      String.raw`INSERT\s+INTO\s+"?users"?[\s(]`,
      String.raw`\buser\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\s*\(`,
      String.raw`\b(?:${[...relations].join('|')})\s*:\s*\{\s*(?:create|createMany|connectOrCreate|upsert)\b`,
    ].join('|'),
    'gi',
  );
  const CONFIRMED =
    /\$transaction\(async \(tx\) => \{\s*await (?:input\.)?permit\.confirm\(tx\);[^;]*INSERT INTO users/g;
  const count = (source: string, pattern: RegExp) => [...source.matchAll(pattern)].length;
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => path.endsWith('.ts') && !/\.(?:spec|testing)\.ts$/.test(path))
    .filter((path) => !path.startsWith('generated/'));
  const text = (path: string) => readFileSync(join(SRC, path), 'utf8');

  it('are these two, and each confirms its permit before the insert', () => {
    expect(files.length).toBeGreaterThan(200);
    // The evaluation corpus fills a throwaway database of its own.
    const found = files
      .filter((path) => !path.startsWith('cli/ai-eval/'))
      .map((path) => ({ path, inserts: count(text(path), INSERT) }))
      .filter(({ inserts }) => inserts > 0);
    expect(found.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'modules/auth/github/github.repository.ts', inserts: 1 },
      { path: 'modules/auth/register/register.repository.ts', inserts: 1 },
    ]);
    for (const { path, inserts } of found) {
      expect(count(text(path), CONFIRMED), path).toBe(inserts);
    }
  });

  it.each([
    'INSERT INTO users (name) VALUES',
    'insert into "users"(name)',
    'tx.user.create({ data })',
    'prisma.user\n  .upsert({',
    'data: { user: { create: { name } } }',
    'data: { createdBy: { connectOrCreate: { where } } }',
  ])('a new insert is seen in any form: %j', (source) => {
    expect(count(source, INSERT)).toBe(1);
  });
});
