// The load seed (UL-425): prisma/seed-long-channel.ts run as `pnpm db:seed:load` runs it, after the
// development seed, on the test database. Two runs in a row leave the same rows with `seq` 1..N
// gapless, every load user is a member of the channel and can read it, and a bad parameter or a
// production NODE_ENV is refused before anything is written.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GetMessagesResponse, LoginResponseSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { LONG_CHANNEL_ID } from '../../prisma/seed-ids.js';
import { uuidv5 } from '../../prisma/seed-uuid.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const API_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const run = promisify(execFile);

function script(file: string, args: readonly string[] = [], env: NodeJS.ProcessEnv = {}) {
  return run(process.execPath, ['--import', 'tsx', file, ...args], {
    cwd: API_ROOT,
    env: { ...process.env, ...env },
  });
}

const seedLoad = (env: NodeJS.ProcessEnv = {}) =>
  script('prisma/seed-long-channel.ts', ['--load'], env);

async function snapshot() {
  const { prisma } = stand;
  const messages = await prisma.message.findMany({
    where: { channelId: LONG_CHANNEL_ID },
    select: { seq: true, authorId: true, clientMsgId: true, body: true },
    orderBy: { seq: 'asc' },
  });
  return {
    users: await prisma.user.count(),
    workspaceMembers: await prisma.workspaceMember.count(),
    projectMembers: await prisma.projectMember.count(),
    channelMembers: await prisma.channelMember.count({ where: { channelId: LONG_CHANNEL_ID } }),
    lastSeq: (await prisma.channel.findUniqueOrThrow({ where: { id: LONG_CHANNEL_ID } })).lastSeq,
    messages,
  };
}

async function login(email: string, password: string) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
}

describe('uuidv5', () => {
  it('matches the RFC 9562 test vector', () => {
    // RFC 9562 Appendix A.4: the DNS namespace and "www.example.com".
    expect(uuidv5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe(
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    );
  });

  it('rejects a namespace that is not a UUID', () => {
    expect(() => uuidv5('x', 'not-a-uuid')).toThrow(/not a UUID/);
  });
});

describe('load seed', () => {
  it('creates 50 users and 10 000 messages, and a second run changes nothing', async () => {
    await script('prisma/seed.ts');
    await seedLoad();
    const first = await snapshot();
    await seedLoad({ NODE_ENV: '' });
    const second = await snapshot();
    expect(second).toEqual(first);

    // owner + member of the dev seed, plus 50 load users, all in workspace, project and channel.
    expect(first.users).toBe(52);
    expect(first.workspaceMembers).toBe(52);
    expect(first.projectMembers).toBe(52);
    expect(first.channelMembers).toBe(52);

    expect(first.lastSeq).toBe(10_000n);
    expect(first.messages).toHaveLength(10_000);
    expect(first.messages.map((message) => message.seq)).toEqual(
      Array.from({ length: 10_000 }, (_, i) => BigInt(i + 1)),
    );
    expect(new Set(first.messages.map((message) => message.clientMsgId)).size).toBe(10_000);
    expect(first.messages[0]!.clientMsgId).toBe(uuidv5(`seed:${LONG_CHANNEL_ID}:1`));
    // Every member authored messages, and the bodies differ in length.
    expect(new Set(first.messages.map((message) => message.authorId)).size).toBe(52);
    expect(new Set(first.messages.map((message) => message.body.length)).size).toBeGreaterThan(5);

    // The channel opens under a load user signed in with the documented password.
    const response = await login('LOAD-50@users.invalid', 'load-dev-password');
    expect(response.status).toBe(200);
    const { accessToken } = LoginResponseSchema.parse(await response.json());
    const page = await fetch(
      `${await stand.apps[0]!.getUrl()}/api/channels/${LONG_CHANNEL_ID}/messages`,
      { headers: { authorization: `Bearer ${accessToken}` } },
    );
    expect(page.status).toBe(200);
    const body = GetMessagesResponse.parse(await page.json());
    expect(body.hasMore).toBe(true);
    expect(body.messages.at(-1)!.seq).toBe('10000');
  }, 180_000);

  it('takes the counts from SEED_MESSAGE_COUNT and SEED_USER_COUNT', async () => {
    await script('prisma/seed.ts');
    await seedLoad({ SEED_MESSAGE_COUNT: '120', SEED_USER_COUNT: '3' });
    const result = await snapshot();
    expect(result.users).toBe(5);
    expect(result.channelMembers).toBe(5);
    expect(result.messages).toHaveLength(120);
    expect(result.lastSeq).toBe(120n);
  }, 60_000);

  it('refuses an email already taken by another account', async () => {
    await script('prisma/seed.ts');
    await stand.prisma.user.create({
      data: { name: 'Someone', email: 'Load-01@users.invalid', passwordHash: 'x' },
    });
    const failure: unknown = await seedLoad({ SEED_USER_COUNT: '2' }).then(
      () => null,
      (error: unknown) => error,
    );
    expect((failure as { stderr: string }).stderr).toContain('already belong to other accounts');
    expect(await stand.prisma.message.count({ where: { channelId: LONG_CHANNEL_ID } })).toBe(0);
  }, 60_000);

  it.each([
    [{ SEED_USER_COUNT: '-1' }, 'SEED_USER_COUNT must be an integer'],
    [{ SEED_USER_COUNT: '1000' }, 'SEED_USER_COUNT must be an integer'],
    [{ SEED_USER_PASSWORD: 'short' }, 'SEED_USER_PASSWORD must be at least 8'],
    [{ NODE_ENV: 'production' }, 'must not run in production'],
  ])(
    'refuses %o and writes nothing',
    async (env, message) => {
      const before = await stand.prisma.user.count();
      const failure: unknown = await seedLoad(env).then(
        () => null,
        (error: unknown) => error,
      );
      expect((failure as { stderr: string }).stderr).toContain(message);
      expect(await stand.prisma.user.count()).toBe(before);
    },
    30_000,
  );
});
