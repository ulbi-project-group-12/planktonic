// Members whose account is blocked, in the member lists (UL-1106): only on request, only to those
// who may remove them, and nothing tells the others that somebody is blocked (ADR-0002, rule P-4).
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { type ChannelRole, ProjectRole, WsRole } from '../../src/generated/prisma/client.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'] });
const app = () => stand.apps[0]!;

const ASKED = '?includeBlocked=true';

async function call(method: 'GET' | 'DELETE', actor: string, path: string) {
  const response = await fetch(`${await app().getUrl()}/api${path}`, {
    method,
    headers: { authorization: await authorization(app(), actor) },
  });
  return { status: response.status, text: await response.text() };
}

async function createUser(name: string): Promise<string> {
  const { id } = await stand.prisma.user.create({
    data: {
      name,
      email: `${name}-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    },
    select: { id: true },
  });
  return id;
}

const setBlocked = (id: string, blocked: boolean) =>
  stand.prisma.user.update({
    where: { id },
    data: {
      deactivatedAt: blocked ? new Date() : null,
      deactivationReason: blocked ? 'A secret reason' : null,
    },
  });

/**
 * `lead` manages the project and the PRIVATE channel and is a plain member of the workspace. Three
 * people are blocked: a member, an admin and a member who is only in the workspace.
 */
async function setup() {
  const names = ['owner', 'admin', 'lead', 'peer', 'target', 'chief', 'other', 'outsider'] as const;
  const ids = {} as Record<(typeof names)[number], string>;
  for (const name of names) ids[name] = await createUser(name);
  const slug = `ws-${randomUUID().slice(0, 8)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: ids.owner, role: WsRole.OWNER },
          { userId: ids.admin, role: WsRole.ADMIN },
          { userId: ids.chief, role: WsRole.ADMIN },
          ...[ids.lead, ids.peer, ids.target, ids.other].map((userId) => ({
            userId,
            role: WsRole.MEMBER,
          })),
        ],
      },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: {
            create: [
              { userId: ids.lead, role: ProjectRole.ADMIN },
              { userId: ids.owner, role: ProjectRole.MEMBER },
              { userId: ids.peer, role: ProjectRole.MEMBER },
              { userId: ids.target, role: ProjectRole.MEMBER },
              { userId: ids.chief, role: ProjectRole.MEMBER },
            ],
          },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    select: { id: true, projects: { select: { id: true } } },
  });
  const channel = async (type: 'PUBLIC' | 'PRIVATE', members: [string, ChannelRole][]) => {
    const { id } = await stand.prisma.channel.create({
      data: {
        name: type.toLowerCase(),
        type,
        workspaceId: workspace.id,
        projectId: workspace.projects[0]!.id,
        createdById: ids.lead,
        members: { create: members.map(([userId, role]) => ({ userId, role })) },
      },
      select: { id: true },
    });
    return `/workspaces/${slug}/channels/${id}/members`;
  };
  const lists = {
    workspace: `/workspaces/${slug}/members`,
    project: `/workspaces/${slug}/projects/WEB/members`,
    open: await channel('PUBLIC', [[ids.lead, 'ADMIN']]),
    closed: await channel('PRIVATE', [
      [ids.lead, 'ADMIN'],
      [ids.peer, 'MEMBER'],
      [ids.target, 'MEMBER'],
    ]),
  };
  for (const id of [ids.target, ids.chief, ids.other]) await setBlocked(id, true);
  return { ids, slug, lists };
}
type World = Awaited<ReturnType<typeof setup>>;
type Person = keyof World['ids'];
type List = keyof World['lists'];

interface Row {
  userId: string;
  name: string;
  role: string;
  blocked?: boolean;
  canRemove?: boolean;
}

/** The names in a list, a blocked person with `!`. */
async function read({ ids, lists }: World, list: List, as: Person, query = ASKED) {
  const answer = await call('GET', ids[as], `${lists[list]}${query}`);
  expect(answer.status, answer.text).toBe(200);
  const body = JSON.parse(answer.text) as Row[] | { members: Row[] };
  const rows = Array.isArray(body) ? body : body.members;
  return rows.map(({ name, blocked }) => (blocked ? `${name}!` : name));
}

describe('somebody without the right to remove', () => {
  it.each<[Person, List]>([
    ['peer', 'workspace'],
    ['peer', 'project'],
    ['peer', 'open'],
    ['peer', 'closed'],
    // A project admin who is a plain member of the workspace.
    ['lead', 'workspace'],
    // Nobody is removed from a PUBLIC channel, so nobody has the right there.
    ['lead', 'open'],
    ['owner', 'open'],
  ])('%s gets the same bytes of the %s list with the parameter and without', async (as, list) => {
    const world = await setup();
    const { ids, lists } = world;

    const plain = await call('GET', ids[as], lists[list]);
    const asked = await call('GET', ids[as], `${lists[list]}${ASKED}`);

    expect(plain.status).toBe(200);
    expect(asked).toEqual(plain);
    expect(asked.text).not.toMatch(/blocked|deactivated|secret/i);
    for (const hidden of ['target', 'chief', 'other'] as const) {
      expect(asked.text).not.toContain(ids[hidden]);
    }
  });

  it.each<[Person, List]>([
    ['outsider', 'workspace'],
    ['outsider', 'project'],
    ['outsider', 'open'],
    ['outsider', 'closed'],
    // The administrative role of the workspace opens no PRIVATE channel.
    ['admin', 'closed'],
    ['owner', 'closed'],
  ])('%s does not see the %s list at all', async (as, list) => {
    const { ids, lists } = await setup();

    const plain = await call('GET', ids[as], lists[list]);

    expect(plain.status).toBe(404);
    expect(await call('GET', ids[as], `${lists[list]}${ASKED}`)).toEqual(plain);
  });
});

it.each<[Person, List, string[]]>([
  ['owner', 'workspace', ['admin', 'lead', 'owner', 'peer']],
  ['admin', 'workspace', ['admin', 'lead', 'owner', 'peer']],
  ['owner', 'project', ['lead', 'owner', 'peer']],
  ['lead', 'project', ['lead', 'owner', 'peer']],
  ['lead', 'closed', ['lead', 'peer']],
])('%s, who has the right, sees nobody blocked in the %s list unasked', async (as, list, names) => {
  const world = await setup();
  for (const query of ['', '?includeBlocked=false']) {
    expect(await read(world, list, as, query)).toEqual(names);
  }
  const { text } = await call('GET', world.ids[as], world.lists[list]);
  expect(text).not.toMatch(/blocked|deactivated|secret/i);
});

it.each<[Person, List, string[]]>([
  ['owner', 'workspace', ['admin', 'chief!', 'lead', 'other!', 'owner', 'peer', 'target!']],
  // An admin removes no admin (#588 answers them 404), so the list does not name one either.
  ['admin', 'workspace', ['admin', 'lead', 'other!', 'owner', 'peer', 'target!']],
  // Whoever manages the project removes anybody from it, an admin of the workspace included.
  ['owner', 'project', ['chief!', 'lead', 'owner', 'peer', 'target!']],
  ['admin', 'project', ['chief!', 'lead', 'owner', 'peer', 'target!']],
  ['lead', 'project', ['chief!', 'lead', 'owner', 'peer', 'target!']],
  ['lead', 'closed', ['lead', 'peer', 'target!']],
])('%s asks for the blocked in the %s list and gets them marked', async (as, list, names) => {
  const world = await setup();
  expect(await read(world, list, as)).toEqual(names);
  const { text } = await call('GET', world.ids[as], `${world.lists[list]}${ASKED}`);
  expect(text).not.toMatch(/deactivated|secret/i);
});

it('shows a blocked owner to an admin, who may remove members, and to no plain member', async () => {
  const world = await setup();
  await setBlocked(world.ids.owner, true);

  expect(await read(world, 'workspace', 'admin')).toContain('owner!');
  expect(await read(world, 'workspace', 'admin', '')).not.toContain('owner');
  expect(await read(world, 'workspace', 'lead')).not.toContain('owner');
});

it.each<[Person, List]>([
  ['owner', 'workspace'],
  ['admin', 'workspace'],
  ['lead', 'project'],
  ['lead', 'closed'],
])('what %s sees as blocked in the %s list can be removed there', async (as, list) => {
  const world = await setup();
  const { ids, lists } = world;
  const body = JSON.parse((await call('GET', ids[as], `${lists[list]}${ASKED}`)).text) as
    Row[] | { members: Row[] };
  const blocked = (Array.isArray(body) ? body : body.members).filter((row) => row.blocked);
  expect(blocked.length).toBeGreaterThan(0);

  for (const { userId, canRemove } of blocked) {
    if (list === 'closed') expect(canRemove).toBe(true);
    expect((await call('DELETE', ids[as], `${lists[list]}/${userId}`)).status).toBe(204);
  }

  expect((await read(world, list, as)).filter((name) => name.endsWith('!'))).toEqual([]);
});

it('follows a ban and an unban on the next read', async () => {
  const world = await setup();
  const { ids } = world;

  await setBlocked(ids.target, false);
  await setBlocked(ids.peer, true);

  for (const [list, as] of [
    ['workspace', 'admin'],
    ['project', 'lead'],
    ['closed', 'lead'],
  ] as const) {
    const names = await read(world, list, as);
    expect(names).toContain('target');
    expect(names).toContain('peer!');
  }
});

it('offers no blocked person as somebody to invite to a channel', async () => {
  const { ids, lists } = await setup();
  const { text } = await call('GET', ids.lead, `${lists.closed}${ASKED}`);
  // `chief` is in the project, not in the channel, and blocked.
  expect(JSON.parse(text)).toMatchObject({
    canInvite: true,
    inviteCandidates: [{ userId: ids.owner, name: 'owner' }],
  });
});

it('refuses another value of the parameter to everybody alike', async () => {
  const { ids, lists } = await setup();
  for (const as of ['owner', 'peer'] as const) {
    expect((await call('GET', ids[as], `${lists.workspace}?includeBlocked=yes`)).status).toBe(400);
  }
});
