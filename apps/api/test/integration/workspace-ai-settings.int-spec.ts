// The own AI provider of a workspace (UL-537): who may read and change it, a key that never comes
// back, the address rules, lost updates, the journal, and a server without or with another key ring.
import { AiGateWaiters } from '../../src/modules/ai/ai-gate-waiters.js';
import { AiProviderChecks } from '../../src/modules/ai/ai-provider-check.js';
import { AiRequestsRepository } from '../../src/modules/ai/ai-requests.repository.js';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { UpdateWorkspaceAiSettingsRequest, WorkspaceAiSettingsResponse } from '@app/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { AuditService } from '../../src/core/audit/audit.service.js';
import type { Env } from '../../src/core/config/env.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { type Prisma, WsRole } from '../../src/generated/prisma/client.js';
import { WorkspaceAiSettingsRepository } from '../../src/modules/ai/workspace-ai-settings.repository.js';
import { WorkspaceAiSettingsService } from '../../src/modules/ai/workspace-ai-settings.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'] });
const owner = DEFAULT_AUTHOR_ID;
const SLUG = 'own-model';
const KEY = 'unit-provider-key-aaaa-1234';
const OTHER_KEY = 'unit-provider-key-bbbb-5678';

const formWithoutKey: UpdateWorkspaceAiSettingsRequest = {
  baseUrl: 'https://api.example.com/v1',
  chatModel: 'vendor/model',
  enabled: true,
  dailyTokenBudget: 200_000,
  rpmLimit: null,
  base: null,
};
const form = { ...formWithoutKey, apiKey: KEY };

afterEach(() => vi.restoreAllMocks());

async function createUser(name: string): Promise<string> {
  const { id } = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return id;
}

async function createWorkspace(slug: string, members: [string, WsRole][]): Promise<string> {
  const { id } = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: members.map(([userId, role]) => ({ userId, role })) },
    },
    select: { id: true },
  });
  return id;
}

async function setup() {
  const [admin, member, outsider] = [
    await createUser('admin'),
    await createUser('member'),
    await createUser('outsider'),
  ];
  const workspaceId = await createWorkspace(SLUG, [
    [owner, WsRole.OWNER],
    [admin, WsRole.ADMIN],
    [member, WsRole.MEMBER],
  ]);
  return { workspaceId, admin, member, outsider };
}

interface Answer {
  status: number;
  text: string;
  body: WorkspaceAiSettingsResponse & { code?: string; issues?: { path: string; code: string }[] };
}

async function call(
  header: string | null,
  method: string,
  body?: object,
  path = '',
): Promise<Answer> {
  const response = await fetch(
    `${await stand.apps[0]!.getUrl()}/api/workspaces/${SLUG}/ai-settings${path}`,
    {
      method,
      headers: {
        ...(header ? { authorization: header } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text || 'null') as Answer['body'] };
}

const as = (userId: string) => authorization(stand.apps[0]!, userId);
const row = (workspaceId: string) =>
  stand.prisma.workspaceAiSettings.findUnique({ where: { workspaceId } });
const journal = () =>
  stand.prisma.auditLog.findMany({
    where: { action: { startsWith: 'workspace.ai_settings.' } },
    orderBy: { createdAt: 'asc' },
  });
const setRole = (workspaceId: string, userId: string, role: WsRole) =>
  stand.prisma.workspaceMember.update({
    where: { workspaceId_userId: { workspaceId, userId } },
    data: { role },
  });

/** The service of a server with another environment, on the same database. */
function serverWith(env: Partial<Env>, byok = true) {
  return new WorkspaceAiSettingsService(
    stand.apps[0]!.get(WorkspaceAiSettingsRepository),
    stand.apps[0]!.get(AccessService),
    stand.apps[0]!.get(AuditService),
    settingsStub({ 'ai.byok_enabled': byok }),
    stand.apps[0]!.get(AiRequestsRepository),
    stand.apps[0]!.get(AiGateWaiters),
    stand.apps[0]!.get(AiProviderChecks),
    { get: (name: keyof Env) => env[name] } as unknown as ConfigService<Env, true>,
  );
}
const ringOf = (version: string, fill: string) =>
  `${version}:${Buffer.from(fill.repeat(32)).toString('base64')}`;
const caller = { userId: owner, sessionId: randomUUID(), request: {} } as Parameters<
  WorkspaceAiSettingsService['save']
>[1];

describe('access to /api/workspaces/:slug/ai-settings', () => {
  const routes: [string, object?, string?][] = [
    ['GET'],
    ['PUT', form],
    ['DELETE'],
    ['POST', undefined, '/test'],
  ];

  it('lets the owner and an admin in', async () => {
    const { admin } = await setup();
    for (const userId of [owner, admin]) {
      const header = await as(userId);
      expect((await call(header, 'GET')).body).toEqual({ available: true, own: null });
      expect((await call(header, 'PUT', form)).status).toBe(200);
      expect((await call(header, 'DELETE')).status).toBe(204);
    }
  });

  it('refuses a member and hides the workspace from everybody else', async () => {
    const { workspaceId, admin, member, outsider } = await setup();
    // The same rights, but in another workspace.
    await createWorkspace('second', [[outsider, WsRole.OWNER]]);
    await stand.prisma.workspaceMember.delete({
      where: { workspaceId_userId: { workspaceId, userId: admin } },
    });
    for (const [method, body, path] of routes) {
      expect(await call(await as(member), method, body, path)).toMatchObject({
        status: 403,
        body: { code: 'workspace.update_forbidden' },
      });
      for (const userId of [outsider, admin]) {
        expect(await call(await as(userId), method, body, path)).toMatchObject({
          status: 404,
          body: { code: 'workspace.not_found' },
        });
      }
    }
    expect(await row(workspaceId)).toBeNull();
    expect(await journal()).toEqual([]);
  });

  it('takes the right away with the role', async () => {
    const { workspaceId, admin } = await setup();
    const header = await as(admin);
    expect((await call(header, 'PUT', form)).status).toBe(200);
    await setRole(workspaceId, admin, WsRole.MEMBER);
    for (const [method, body, path] of routes) {
      expect((await call(header, method, body, path)).status).toBe(403);
    }
    expect(await row(workspaceId)).not.toBeNull();
  });

  it('refuses an anonymous caller, a blocked account and a support session', async () => {
    const { workspaceId, admin } = await setup();
    const blocked = await as(admin);
    await stand.prisma.user.update({ where: { id: admin }, data: { deactivatedAt: new Date() } });
    const support = await impersonate(stand, owner);
    for (const [method, body, path] of routes) {
      expect((await call(null, method, body, path)).status).toBe(401);
      expect((await call(blocked, method, body, path)).status).toBe(401);
      expect(await call(support, method, body, path)).toMatchObject({
        status: 403,
        body: { code: method === 'GET' ? 'impersonation.forbidden' : 'impersonation.read_only' },
      });
    }
    expect(await row(workspaceId)).toBeNull();
  });
});

describe('the access key', () => {
  it('is sealed and comes back in no answer and no journal record', async () => {
    const { workspaceId } = await setup();
    const header = await as(owner);
    const saved = await call(header, 'PUT', { ...form, baseUrl: 'https://API.example.com/v1/' });
    const read = await call(header, 'GET');
    const stored = (await row(workspaceId))!;

    expect(saved.status).toBe(200);
    expect(read.body).toEqual(saved.body);
    expect(saved.body).toEqual({
      available: true,
      own: {
        baseUrl: 'https://api.example.com/v1',
        chatModel: 'vendor/model',
        apiKeyLast4: '1234',
        apiKeyUsable: true,
        enabled: true,
        dailyTokenBudget: 200_000,
        rpmLimit: null,
        version: stored.version,
        lastCheckedAt: null,
        lastCheckError: null,
      },
    });
    expect(stored).toMatchObject({ updatedById: owner });
    await call(header, 'PUT', { ...form, apiKey: OTHER_KEY, base: stored.version });
    await call(header, 'DELETE');
    const records = JSON.stringify(await journal());
    for (const text of [saved.text, read.text, records]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(OTHER_KEY);
      expect(text).not.toContain(stored.apiKeyCiphertext);
    }
    expect(records).not.toContain('1234');
    expect(JSON.stringify(stored)).not.toContain(KEY);
  });

  it('stays for a save without it, and is replaced by a new one', async () => {
    const { workspaceId } = await setup();
    const header = await as(owner);
    const first = await call(header, 'PUT', form);
    const before = (await row(workspaceId))!;
    const kept = await call(header, 'PUT', {
      ...formWithoutKey,
      chatModel: 'vendor/other',
      base: first.body.own!.version,
    });
    expect(kept.body.own).toMatchObject({ chatModel: 'vendor/other', apiKeyLast4: '1234' });
    expect((await row(workspaceId))!.apiKeyCiphertext).toBe(before.apiKeyCiphertext);

    const replaced = await call(header, 'PUT', {
      ...form,
      apiKey: OTHER_KEY,
      base: kept.body.own!.version,
    });
    expect(replaced.body.own).toMatchObject({ apiKeyLast4: '5678', apiKeyUsable: true });
    expect((await journal()).map(({ after }) => after)).toMatchObject([
      { keyChanged: true },
      { keyChanged: false, chatModel: 'vendor/other' },
      { keyChanged: true },
    ]);
  });

  it('is asked for on the first save and for another address', async () => {
    const { workspaceId } = await setup();
    const header = await as(owner);
    expect(await call(header, 'PUT', formWithoutKey)).toMatchObject({
      status: 400,
      body: { issues: [{ path: 'apiKey', code: 'validation.required' }] },
    });
    const { version } = (await call(header, 'PUT', form)).body.own!;
    const before = await row(workspaceId);
    for (const baseUrl of [
      'https://elsewhere.example.com/v1',
      'https://api.example.com:8443/v1',
      'https://api.example.com/v2',
    ]) {
      for (const enabled of [true, false]) {
        expect(
          await call(header, 'PUT', { ...formWithoutKey, baseUrl, enabled, base: version }),
        ).toMatchObject({
          status: 400,
          body: {
            code: 'validation.failed',
            issues: [{ path: 'apiKey', code: 'ai.provider_key_required' }],
          },
        });
      }
    }
    expect(await row(workspaceId)).toEqual(before);
    expect(await journal()).toHaveLength(1);
  });

  it('opens in no other workspace and for no other address', async () => {
    const { workspaceId } = await setup();
    const header = await as(owner);
    await call(header, 'PUT', form);
    const stored = (await row(workspaceId))!;
    await createWorkspace('second', [[owner, WsRole.OWNER]]);
    const second = await stand.prisma.workspace.findUniqueOrThrow({ where: { slug: 'second' } });
    await stand.prisma.workspaceAiSettings.create({ data: { ...stored, workspaceId: second.id } });
    await stand.prisma.workspaceAiSettings.update({
      where: { workspaceId },
      data: { baseUrl: 'https://elsewhere.example.com' },
    });
    const url = `${await stand.apps[0]!.getUrl()}/api/workspaces/second/ai-settings`;
    const copied = await fetch(url, { headers: { authorization: header } });
    expect(await copied.json()).toMatchObject({ own: { apiKeyUsable: false } });
    expect((await call(header, 'GET')).body.own).toMatchObject({ apiKeyUsable: false });
  });
});

describe('the address', () => {
  it('is refused when it is internal or not https, and nothing is stored', async () => {
    const { workspaceId } = await setup();
    const header = await as(owner);
    for (const baseUrl of [
      'http://api.example.com/v1',
      'https://localhost/v1',
      'https://10.1.2.3',
      'https://2130706433',
      'https://169.254.169.254',
      'https://metadata',
      'https://[::ffff:127.0.0.1]',
      'http://ollama.internal:8080',
    ]) {
      expect(await call(header, 'PUT', { ...form, baseUrl })).toMatchObject({
        status: 400,
        body: {
          code: 'validation.failed',
          issues: [{ path: 'baseUrl', code: 'ai.provider_url_not_allowed' }],
        },
      });
    }
    expect(await row(workspaceId)).toBeNull();
  });

  it('may be internal for a host of the environment', async () => {
    await setup();
    const baseUrl = 'http://ollama.internal:11434/v1';
    const { body } = await call(await as(owner), 'PUT', { ...form, baseUrl });
    expect(body.own).toMatchObject({ baseUrl });
  });
});

describe('a save', () => {
  it('is refused when other settings were stored since the form was loaded', async () => {
    const { workspaceId, admin } = await setup();
    const header = await as(owner);
    const { version } = (await call(header, 'PUT', form)).body.own!;
    const second = (await call(await as(admin), 'PUT', { ...form, base: version })).body.own!;
    expect(second.version).not.toBe(version);
    for (const base of [version, null, randomUUID()]) {
      expect(await call(header, 'PUT', { ...form, chatModel: 'late', base })).toMatchObject({
        status: 409,
        body: { code: 'request.conflict' },
      });
    }
    expect(await row(workspaceId)).toMatchObject({ chatModel: 'vendor/model', updatedById: admin });
    // Removed meanwhile: the form was about settings that are gone.
    await call(header, 'DELETE');
    expect((await call(header, 'PUT', { ...form, base: second.version })).status).toBe(409);
    expect(await row(workspaceId)).toBeNull();
    expect(await journal()).toHaveLength(3);
  });

  it('forgets the last connection check', async () => {
    const { workspaceId } = await setup();
    const header = await as(owner);
    const { version } = (await call(header, 'PUT', form)).body.own!;
    await stand.prisma.workspaceAiSettings.update({
      where: { workspaceId },
      data: { lastCheckedAt: new Date(), lastCheckError: 'ai.provider_timeout' },
    });
    expect((await call(header, 'GET')).body.own).toMatchObject({
      lastCheckedAt: expect.any(String) as string,
      lastCheckError: 'ai.provider_timeout',
    });
    // A check is no change of the settings: the open form still saves.
    expect((await call(header, 'PUT', { ...formWithoutKey, base: version })).status).toBe(200);
    expect(await row(workspaceId)).toMatchObject({ lastCheckedAt: null, lastCheckError: null });
  });
});

describe('the journal', () => {
  it('says who changed what', async () => {
    const { workspaceId, admin } = await setup();
    const header = await as(admin);
    await call(header, 'PUT', form);
    await call(header, 'DELETE');
    // Nothing left to remove: no second record.
    expect((await call(header, 'DELETE')).status).toBe(204);

    const values = {
      baseUrl: form.baseUrl,
      chatModel: form.chatModel,
      enabled: true,
      dailyTokenBudget: 200_000,
      rpmLimit: null,
    };
    const common = { actorUserId: admin, targetType: 'workspace', targetId: workspaceId };
    const records = await journal();
    expect(records).toMatchObject([
      { ...common, action: 'workspace.ai_settings.update' },
      { ...common, action: 'workspace.ai_settings.remove' },
    ]);
    expect(records.map(({ before, after }) => [before, after])).toEqual([
      [null, { ...values, keyChanged: true }],
      [values, null],
    ]);
  });

  it('stops a change it cannot record, and the error holds no key', async () => {
    const { workspaceId } = await setup();
    const header = await as(owner);
    const { version } = (await call(header, 'PUT', form)).body.own!;
    const before = (await row(workspaceId))!;
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(stand.apps[0]!.get(AuditService), 'record').mockRejectedValue(new Error('no journal'));

    const change = { ...form, apiKey: OTHER_KEY, base: version };
    const refused = await call(header, 'PUT', change);
    expect(refused).toMatchObject({ status: 500, body: { code: 'server.internal' } });
    expect((await call(header, 'DELETE')).status).toBe(500);
    expect(await row(workspaceId)).toEqual(before);
    expect(logged).toHaveBeenCalled();
    for (const text of [refused.text, inspect(logged.mock.calls, { depth: 10 })]) {
      expect(text).not.toContain(OTHER_KEY);
      expect(text).not.toContain(before.apiKeyCiphertext);
    }
  });
});

describe('a server with another environment', () => {
  const unavailable = { status: 503, response: { code: 'ai.own_provider_unavailable' } };

  it('without the encryption key shows what is stored, takes nothing new and can remove it', async () => {
    const { workspaceId } = await setup();
    const { own } = (await call(await as(owner), 'PUT', form)).body;
    const server = serverWith({});
    expect(await server.get(SLUG, owner)).toEqual({
      available: false,
      own: { ...own, apiKeyUsable: false },
    });
    await expect(server.save(SLUG, caller, { ...form, base: own!.version })).rejects.toMatchObject(
      unavailable,
    );
    await server.remove(SLUG, caller);
    expect(await row(workspaceId)).toBeNull();
    expect(await server.get(SLUG, owner)).toEqual({ available: false, own: null });
  });

  it('tells nobody but the owner and admins that it takes nothing', async () => {
    const { member, outsider } = await setup();
    const server = serverWith({});
    const save = (userId: string) => server.save(SLUG, { ...caller, userId }, form);
    await expect(save(member)).rejects.toMatchObject({ status: 403 });
    await expect(save(outsider)).rejects.toMatchObject({ status: 404 });
  });

  it('with the switch of the platform off takes nothing new', async () => {
    await setup();
    const server = serverWith({ AI_KEYS_ENCRYPTION_KEYS: ringOf('v1', 'a') }, false);
    expect(await server.get(SLUG, owner)).toEqual({ available: false, own: null });
    await expect(server.save(SLUG, caller, form)).rejects.toMatchObject(unavailable);
  });

  it('with a new current key still reads the old one, and without the old one says so', async () => {
    await setup();
    const [v1, v2] = [ringOf('v1', 'a'), ringOf('v2', 'b')];
    const { own } = await serverWith({ AI_KEYS_ENCRYPTION_KEYS: v1 }).save(SLUG, caller, form);
    const both = serverWith({ AI_KEYS_ENCRYPTION_KEYS: `${v2},${v1}` });
    expect((await both.get(SLUG, owner)).own).toMatchObject({ apiKeyUsable: true });

    // The old version left the ring, or the same version has another key now.
    for (const ring of [v2, ringOf('v1', 'c')]) {
      const server = serverWith({ AI_KEYS_ENCRYPTION_KEYS: ring });
      expect(await server.get(SLUG, owner)).toEqual({
        available: true,
        own: { ...own, apiKeyUsable: false },
      });
      await expect(
        server.save(SLUG, caller, { ...formWithoutKey, base: own!.version }),
      ).rejects.toMatchObject({
        status: 400,
        response: { issues: [{ path: 'apiKey', code: 'ai.provider_key_required' }] },
      });
    }

    const server = serverWith({ AI_KEYS_ENCRYPTION_KEYS: v2 });
    // It can be switched off as it is, and works again with the key entered once more.
    const off = { ...formWithoutKey, enabled: false, base: own!.version };
    const { own: disabled } = await server.save(SLUG, caller, off);
    expect(disabled).toMatchObject({ enabled: false, apiKeyUsable: false });
    const again = await server.save(SLUG, caller, { ...form, base: disabled!.version });
    expect(again.own).toMatchObject({ enabled: true, apiKeyUsable: true });
  });
});

describe('a right lost after the first check', () => {
  const settings = {
    baseUrl: 'https://api.example.com',
    chatModel: 'm',
    apiKeyCiphertext: 'v1:sealed',
    apiKeyLast4: null,
    enabled: true,
    dailyTokenBudget: null,
    rpmLimit: null,
  };

  it('stops the write inside the transaction', async () => {
    const { workspaceId, admin, outsider } = await setup();
    const access = stand.apps[0]!.get(AccessService);
    const repository = stand.apps[0]!.get(WorkspaceAiSettingsRepository);
    const record = vi.fn(() => Promise.resolve());
    const canUpdate = (role: WsRole) => access.canUpdateWorkspace(role);
    const attempts = (userId: string) => [
      () => repository.save({ workspaceId, userId, canUpdate }, () => settings, record),
      () => repository.remove({ workspaceId, userId, canUpdate }, record),
      () => repository.beforeCheck({ workspaceId, userId, canUpdate }, record),
    ];
    const expectRefused = async (userId: string, status: number) => {
      for (const attempt of attempts(userId)) {
        await expect(attempt()).rejects.toMatchObject({ status });
      }
    };

    await call(await as(owner), 'PUT', form);
    const before = await row(workspaceId);
    await expectRefused(outsider, 404);
    await setRole(workspaceId, admin, WsRole.MEMBER);
    await expectRefused(admin, 403);
    await setRole(workspaceId, admin, WsRole.ADMIN);
    await stand.prisma.user.update({ where: { id: admin }, data: { deactivatedAt: new Date() } });
    await expectRefused(admin, 404);
    expect(await row(workspaceId)).toEqual(before);
    expect(record).not.toHaveBeenCalled();
  });

  /** Runs the requests up to a lock that `hold` took, lets `change` win, then lets them go on. */
  async function behind(
    requests: readonly (() => Promise<Answer>)[],
    hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
    change: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<Answer[]> {
    let started: Promise<Answer>[] = [];
    await stand.prisma.$transaction(
      async (tx) => {
        await hold(tx);
        started = requests.map((request) => request());
        await waitFor(async () => {
          const [locks] = await stand.prisma.$queryRaw<[{ waiting: bigint }]>`
            SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted`;
          expect(Number(locks.waiting)).toBeGreaterThanOrEqual(requests.length);
        });
        await change(tx);
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    return Promise.all(started);
  }

  it.each([
    ['demoted', 403],
    ['removed', 404],
    ['blocked', 404],
  ] as const)(
    'refuses an admin %s while the save waits for the lock',
    { timeout: caseTimeout(1) },
    async (how, status) => {
      const { workspaceId, admin } = await setup();
      const header = await as(admin);
      const where = { workspaceId_userId: { workspaceId, userId: admin } };
      const change = (tx: Prisma.TransactionClient): Promise<unknown> => {
        if (how === 'removed') return tx.workspaceMember.delete({ where });
        if (how === 'demoted')
          return tx.workspaceMember.update({ where, data: { role: WsRole.MEMBER } });
        return tx.user.update({ where: { id: admin }, data: { deactivatedAt: new Date() } });
      };
      const [answer] = await behind(
        [() => call(header, 'PUT', form)],
        (tx) => tx.$queryRaw`SELECT 1 FROM users WHERE id = ${admin}::uuid FOR UPDATE`,
        change,
      );
      expect(answer!.status).toBe(status);
      expect(await row(workspaceId)).toBeNull();
      expect(await journal()).toEqual([]);
    },
  );

  it('stores one of two first saves made at once', { timeout: caseTimeout(1) }, async () => {
    const { workspaceId, admin } = await setup();
    const headers = [await as(owner), await as(admin)];
    const answers = await behind(
      headers.map((header, index) => () => {
        return call(header, 'PUT', { ...form, chatModel: `model-${String(index)}` });
      }),
      (tx) => tx.$queryRaw`SELECT 1 FROM workspaces WHERE id = ${workspaceId}::uuid FOR UPDATE`,
      () => Promise.resolve(),
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = answers.find(({ status }) => status === 200)!;
    expect(await row(workspaceId)).toMatchObject({ version: winner.body.own!.version });
    expect(await journal()).toHaveLength(1);
  });
});
