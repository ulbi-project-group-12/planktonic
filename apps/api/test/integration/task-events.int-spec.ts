import { randomUUID } from 'node:crypto';
import { ListTaskEventsResponseSchema, ValidationErrorResponse } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `it-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { select: { id: true, key: true } } },
  });
  return { workspace, project: workspace.projects[0]! };
}

async function request(
  path: string,
  init: { method?: string; body?: string } = {},
  userId = DEFAULT_AUTHOR_ID,
) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    ...init,
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
  });
}

async function createTask(slug: string, title: string) {
  const response = await request(`/workspaces/${slug}/projects/WEB/tasks`, {
    method: 'POST',
    body: JSON.stringify({ title, description: '' }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string; key: string };
}

async function patchTitle(slug: string, version: number, title: string) {
  const response = await request(`/workspaces/${slug}/projects/WEB/tasks/WEB-1`, {
    method: 'PATCH',
    body: JSON.stringify({ version, title }),
  });
  expect(response.status).toBe(200);
}

function listEvents(slug: string, query = '', userId = DEFAULT_AUTHOR_ID) {
  return request(`/workspaces/${slug}/projects/WEB/tasks/WEB-1/events${query}`, {}, userId);
}

async function createUser(label: string) {
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: label,
      email: `task-events-${label.toLowerCase()}-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
  });
}

describe('GET …/tasks/:taskKey/events (UL-282)', () => {
  it('lists the changes newest first with the author and both values', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'First');
    await patchTitle(workspace.slug, 1, 'Second');
    await patchTitle(workspace.slug, 2, 'Third');

    const response = await listEvents(workspace.slug);
    expect(response.status).toBe(200);
    const page = ListTaskEventsResponseSchema.parse(await response.json());
    expect(page.nextCursor).toBeNull();
    expect(page.events).toHaveLength(2);
    expect(page.events[0]).toMatchObject({
      kind: 'TITLE',
      actorType: 'USER',
      actor: { id: DEFAULT_AUTHOR_ID },
      before: 'Second',
      after: 'Third',
      deliveryId: null,
    });
    expect(page.events[1]).toMatchObject({ before: 'First', after: 'Second' });
    expect(BigInt(page.events[0]!.id)).toBeGreaterThan(BigInt(page.events[1]!.id));
  });

  it('pages by id until the first event, without gaps or repeats', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'v1');
    for (let version = 1; version <= 5; version += 1) {
      await patchTitle(workspace.slug, version, `v${String(version + 1)}`);
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor === null ? '?limit=2' : `?limit=2&beforeId=${cursor}`;
      const page = ListTaskEventsResponseSchema.parse(
        await (await listEvents(workspace.slug, query)).json(),
      );
      seen.push(...page.events.map((event) => event.after ?? ''));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);

    expect(pages).toBe(3);
    expect(seen).toEqual(['v6', 'v5', 'v4', 'v3', 'v2']);
  });

  it('shows an event without a person and reads display text from a saved snapshot', async () => {
    const { workspace } = await fixture();
    const task = await createTask(workspace.slug, 'Automated');
    await stand.prisma.taskEvent.create({
      data: {
        taskId: task.id,
        actorType: 'GITHUB',
        actorId: null,
        kind: 'STATUS',
        before: { columnId: randomUUID(), name: 'Review', category: 'REVIEW' },
        after: { columnId: randomUUID(), name: 'Done', category: 'DONE' },
        deliveryId: 'delivery-1',
      },
    });

    const page = ListTaskEventsResponseSchema.parse(
      await (await listEvents(workspace.slug)).json(),
    );
    expect(page.events).toEqual([
      expect.objectContaining({
        kind: 'STATUS',
        actorType: 'GITHUB',
        actor: null,
        // Only the server knows the delivery.
        deliveryId: null,
        before: 'Review',
        after: 'Done',
      }),
    ]);
  });

  it('answers an empty page for a task nobody changed', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Untouched');
    expect(
      ListTaskEventsResponseSchema.parse(await (await listEvents(workspace.slug)).json()),
    ).toEqual({ events: [], nextCursor: null });
  });

  it('never leaks the events of another task', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'One');
    await createTask(workspace.slug, 'Two');
    const response = await request(`/workspaces/${workspace.slug}/projects/WEB/tasks/WEB-2`, {
      method: 'PATCH',
      body: JSON.stringify({ version: 1, title: 'Two changed' }),
    });
    expect(response.status).toBe(200);
    const page = ListTaskEventsResponseSchema.parse(
      await (await listEvents(workspace.slug)).json(),
    );
    expect(page.events).toEqual([]);
  });

  it('forbids a workspace admin outside the project and hides it from a member', async () => {
    const { workspace } = await fixture();
    await createTask(workspace.slug, 'Restricted');
    await patchTitle(workspace.slug, 1, 'Restricted, changed');

    const admin = await createUser('Admin');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: admin.id, role: 'ADMIN' },
    });
    expect((await listEvents(workspace.slug, '', admin.id)).status).toBe(403);

    const member = await createUser('Member');
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, userId: member.id, role: 'MEMBER' },
    });
    expect((await listEvents(workspace.slug, '', member.id)).status).toBe(404);

    const stranger = await createUser('Stranger');
    expect((await listEvents(workspace.slug, '', stranger.id)).status).toBe(404);

    const app = stand.apps[0]!;
    const anonymous = await fetch(
      `${await app.getUrl()}/api/workspaces/${workspace.slug}/projects/WEB/tasks/WEB-1/events`,
    );
    expect(anonymous.status).toBe(401);
  });

  it('answers 404 for a missing task and 400 for a malformed page query', async () => {
    const { workspace } = await fixture();
    const missing = await request(`/workspaces/${workspace.slug}/projects/WEB/tasks/WEB-9/events`);
    expect(missing.status).toBe(404);

    await createTask(workspace.slug, 'Exists');
    for (const query of ['?beforeId=0', '?beforeId=abc', '?limit=51', '?limit=-1']) {
      const response = await listEvents(workspace.slug, query);
      expect(response.status).toBe(400);
      ValidationErrorResponse.parse(await response.json());
    }
  });
});
