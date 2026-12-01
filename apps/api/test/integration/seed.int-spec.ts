// The development seed (UL-156): prisma/seed.ts run as `pnpm db:seed` runs it, on the test
// database. One run creates the documented fixtures, a second run changes nothing, and
// NODE_ENV=production refuses before writing anything.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const API_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const run = promisify(execFile);

function seed(env: NodeJS.ProcessEnv = {}) {
  return run(process.execPath, ['--import', 'tsx', 'prisma/seed.ts'], {
    cwd: API_ROOT,
    env: { ...process.env, ...env },
  });
}

async function counts() {
  const { prisma } = stand;
  return {
    users: await prisma.user.count(),
    workspaces: await prisma.workspace.count(),
    workspaceMembers: await prisma.workspaceMember.count(),
    projects: await prisma.project.count(),
    projectMembers: await prisma.projectMember.count(),
    channels: await prisma.channel.count(),
    channelMembers: await prisma.channelMember.count(),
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

describe('development seed', () => {
  it('creates the documented users, workspace and project, and a second run adds nothing', async () => {
    await seed();
    const first = await counts();
    // Empty NODE_ENV, as `.env.example` leaves it, means development.
    await seed({ NODE_ENV: '' });
    expect(await counts()).toEqual(first);
    // resetData's placeholder author is the seed's owner (same id), so two users in all.
    expect(first).toEqual({
      users: 2,
      workspaces: 1,
      workspaceMembers: 2,
      projects: 1,
      projectMembers: 2,
      channels: 1,
      channelMembers: 1,
    });

    const workspace = await stand.prisma.workspace.findUniqueOrThrow({
      where: { slug: 'dev' },
      select: {
        members: { select: { role: true, user: { select: { email: true } } } },
        projects: {
          select: {
            key: true,
            members: { select: { role: true, user: { select: { email: true } } } },
          },
        },
      },
    });
    const roles = (members: { role: string; user: { email: string } }[]) =>
      Object.fromEntries(members.map(({ role, user }) => [user.email, role]));
    expect(roles(workspace.members)).toEqual({
      'owner@users.invalid': 'OWNER',
      'member@users.invalid': 'MEMBER',
    });
    expect(workspace.projects).toHaveLength(1);
    expect(workspace.projects[0]!.key).toBe('DEV');
    expect(roles(workspace.projects[0]!.members)).toEqual({
      'owner@users.invalid': 'ADMIN',
      'member@users.invalid': 'MEMBER',
    });

    // The README passwords sign in.
    expect((await login('owner@users.invalid', 'owner-dev-password')).status).toBe(200);
    expect((await login('member@users.invalid', 'member-dev-password')).status).toBe(200);
  }, 60_000);

  it.each(['production', 'prod', 'staging'])(
    'refuses to run with NODE_ENV=%s and writes nothing',
    async (nodeEnv) => {
      const before = await counts();
      const failure: unknown = await seed({ NODE_ENV: nodeEnv }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as { stderr: string }).stderr).toContain('must not run in production');
      expect(await counts()).toEqual(before);
    },
    30_000,
  );
});
