import { randomUUID } from 'node:crypto';
import {
  HttpErrorResponse,
  StandupSettingsResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(label: string) {
  const unique = randomUUID().slice(0, 8);
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: `${label}-${unique}`.slice(0, 15),
      email: `${label}-${unique}@example.test`,
      passwordHash: '!',
    },
  });
}

/**
 * A workspace with project WEB and these people: a project admin, a project member, a workspace
 * admin outside the project and a workspace member outside the project. WEB has an active
 * public channel, a private one and an archived one; project API has a public channel too.
 */
async function fixture() {
  const [projectAdmin, projectMember, workspaceAdmin, outsider] = await Promise.all([
    createUser('padmin'),
    createUser('pmember'),
    createUser('wsadmin'),
    createUser('outsider'),
  ]);
  const slug = `it-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: projectAdmin.id, role: 'MEMBER' },
          { userId: projectMember.id, role: 'MEMBER' },
          { userId: workspaceAdmin.id, role: 'ADMIN' },
          { userId: outsider.id, role: 'MEMBER' },
        ],
      },
    },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [
          { userId: projectAdmin.id, role: 'ADMIN' },
          { userId: projectMember.id, role: 'MEMBER' },
        ],
      },
    },
  });
  const otherProject = await stand.prisma.project.create({
    data: { workspaceId: workspace.id, key: 'API', name: 'Api' },
  });
  const channel = (type: 'PUBLIC' | 'PRIVATE', projectId: string, archived = false) =>
    stand.prisma.channel.create({
      data: {
        workspaceId: workspace.id,
        projectId,
        type,
        name: `chan-${randomUUID().replaceAll('-', '').slice(0, 10)}`,
        createdById: projectAdmin.id,
        archivedAt: archived ? new Date() : null,
      },
    });
  const [daily, secret, archived, foreign] = await Promise.all([
    channel('PUBLIC', project.id),
    channel('PRIVATE', project.id),
    channel('PUBLIC', project.id, true),
    channel('PUBLIC', otherProject.id),
  ]);
  return {
    slug,
    project,
    people: { projectAdmin, projectMember, workspaceAdmin, outsider },
    channels: { daily, secret, archived, foreign },
  };
}

async function getSettings(slug: string, userId: string) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/standup`, {
    headers: { authorization: await authorization(app, userId) },
  });
}

async function putSettings(slug: string, userId: string, body: unknown) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/standup`, {
    method: 'PUT',
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function settings(channelId: string, overrides: Record<string, unknown> = {}) {
  return {
    channelId,
    questions: [{ text: 'Что сделал?' }, { text: 'Что планируешь?' }, { text: 'Что мешает?' }],
    localTime: '10:00',
    days: [5, 1, 2, 3, 4],
    tz: 'Europe/Moscow',
    enabled: true,
    ...overrides,
  };
}

describe('standup settings (UL-370)', () => {
  it('a project member without the admin role cannot change the settings: 403', async () => {
    const { slug, project, people, channels } = await fixture();

    const response = await putSettings(slug, people.projectMember.id, settings(channels.daily.id));

    expect(response.status).toBe(403);
    expect(HttpErrorResponse.parse(await response.json()).code).toBe('standup.manage_forbidden');
    await expect(
      stand.prisma.standupConfig.findUnique({ where: { projectId: project.id } }),
    ).resolves.toBeNull();
  });

  it('somebody outside the project gets 404 for reading and for writing', async () => {
    const { slug, people, channels } = await fixture();

    const read = await getSettings(slug, people.outsider.id);
    expect(read.status).toBe(404);
    expect(HttpErrorResponse.parse(await read.json()).code).toBe('project.not_found');

    const write = await putSettings(slug, people.outsider.id, settings(channels.daily.id));
    expect(write.status).toBe(404);
  });

  it('is empty before the first save, with the caller’s right to change it', async () => {
    const { slug, people, channels } = await fixture();
    // Only active public channels of this project are offered.
    const offered = [{ id: channels.daily.id, name: channels.daily.name, archivedAt: null }];

    const forMember = StandupSettingsResponseSchema.parse(
      await (await getSettings(slug, people.projectMember.id)).json(),
    );
    expect(forMember).toEqual({ config: null, channels: offered, canManage: false });

    const forAdmin = StandupSettingsResponseSchema.parse(
      await (await getSettings(slug, people.projectAdmin.id)).json(),
    );
    expect(forAdmin).toEqual({ config: null, channels: offered, canManage: true });

    // A workspace admin outside the project reads no channel list, but gets the choice here.
    const forWorkspaceAdmin = StandupSettingsResponseSchema.parse(
      await (await getSettings(slug, people.workspaceAdmin.id)).json(),
    );
    expect(forWorkspaceAdmin).toEqual({ config: null, channels: offered, canManage: true });
  });

  it('a project admin saves the settings and everybody in the project reads them back', async () => {
    const { slug, people, channels } = await fixture();

    const saved = await putSettings(slug, people.projectAdmin.id, settings(channels.daily.id));
    expect(saved.status).toBe(200);
    const body = StandupSettingsResponseSchema.parse(await saved.json());
    expect(body.canManage).toBe(true);
    expect(body.config).toMatchObject({
      channelId: channels.daily.id,
      localTime: '10:00',
      days: [1, 2, 3, 4, 5],
      tz: 'Europe/Moscow',
      enabled: true,
    });
    expect(body.config?.questions.map((question) => question.text)).toEqual([
      'Что сделал?',
      'Что планируешь?',
      'Что мешает?',
    ]);

    const read = StandupSettingsResponseSchema.parse(
      await (await getSettings(slug, people.projectMember.id)).json(),
    );
    expect(read).toEqual({ ...body, canManage: false });
  });

  it('a workspace admin outside the project may configure it (ADR-0002 §3)', async () => {
    const { slug, people, channels } = await fixture();

    const response = await putSettings(slug, people.workspaceAdmin.id, settings(channels.daily.id));

    expect(response.status).toBe(200);
  });

  it('keeps question ids across edits, drops foreign ids and switches the standup off', async () => {
    const { slug, people, channels } = await fixture();
    const first = StandupSettingsResponseSchema.parse(
      await (await putSettings(slug, people.projectAdmin.id, settings(channels.daily.id))).json(),
    );
    const [done, plan] = first.config!.questions;
    const foreignId = randomUUID();

    const second = StandupSettingsResponseSchema.parse(
      await (
        await putSettings(
          slug,
          people.projectAdmin.id,
          settings(channels.daily.id, {
            // Reordered, one reworded, one removed, one new and one with an id nobody gave.
            questions: [
              { id: plan!.id, text: 'Что сделаешь сегодня?' },
              { id: done!.id, text: done!.text },
              { id: foreignId, text: 'Настроение?' },
              { text: 'Нужна помощь?' },
            ],
            enabled: false,
            localTime: '09:15',
            days: [7],
            tz: 'Asia/Vladivostok',
          }),
        )
      ).json(),
    );

    const questions = second.config!.questions;
    expect(questions.map((question) => question.text)).toEqual([
      'Что сделаешь сегодня?',
      'Что сделал?',
      'Настроение?',
      'Нужна помощь?',
    ]);
    expect(questions[0]!.id).toBe(plan!.id);
    expect(questions[1]!.id).toBe(done!.id);
    expect(questions[2]!.id).not.toBe(foreignId);
    expect(new Set(questions.map((question) => question.id)).size).toBe(4);
    expect(second.config).toMatchObject({
      enabled: false,
      localTime: '09:15',
      days: [7],
      tz: 'Asia/Vladivostok',
    });
    await expect(stand.prisma.standupConfig.count()).resolves.toBe(1);
  });

  it('keeps naming the configured channel after it is archived', async () => {
    const { slug, people, channels } = await fixture();
    await putSettings(slug, people.projectAdmin.id, settings(channels.daily.id));
    const archivedAt = new Date('2026-12-10T12:00:00.000Z');
    await stand.prisma.channel.update({ where: { id: channels.daily.id }, data: { archivedAt } });

    for (const reader of [people.projectAdmin, people.projectMember, people.workspaceAdmin]) {
      const read = StandupSettingsResponseSchema.parse(
        await (await getSettings(slug, reader.id)).json(),
      );
      expect(read.config?.channelId).toBe(channels.daily.id);
      expect(read.channels).toEqual([
        { id: channels.daily.id, name: channels.daily.name, archivedAt: archivedAt.toISOString() },
      ]);
    }
  });

  it('serializes two first saves of a project into one configuration', async () => {
    const { slug, project, people, channels } = await fixture();

    const responses = await Promise.all([
      putSettings(slug, people.projectAdmin.id, settings(channels.daily.id)),
      putSettings(
        slug,
        people.workspaceAdmin.id,
        settings(channels.daily.id, { localTime: '11:00' }),
      ),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    await expect(
      stand.prisma.standupConfig.count({ where: { projectId: project.id } }),
    ).resolves.toBe(1);
  });

  it.each(['secret', 'archived', 'foreign'] as const)(
    'refuses a %s channel as the standup channel',
    async (which) => {
      const { slug, people, channels } = await fixture();

      const response = await putSettings(
        slug,
        people.projectAdmin.id,
        settings(channels[which].id),
      );

      expect(response.status).toBe(400);
      const body = ValidationErrorResponse.parse(await response.json());
      expect(body.issues).toEqual([
        expect.objectContaining({ path: 'channelId', code: 'standup.channel_invalid' }),
      ]);
    },
  );

  it('refuses a channel that does not exist and an invalid schedule', async () => {
    const { slug, people, channels } = await fixture();

    const missing = await putSettings(slug, people.projectAdmin.id, settings(randomUUID()));
    expect(missing.status).toBe(400);

    const invalid = await putSettings(
      slug,
      people.projectAdmin.id,
      settings(channels.daily.id, { localTime: '25:00', tz: '+03:00', days: [] }),
    );
    expect(invalid.status).toBe(400);
    const codes = ValidationErrorResponse.parse(await invalid.json()).issues.map(
      (issue) => issue.code,
    );
    expect(codes).toEqual(
      expect.arrayContaining([
        'standup.local_time_invalid',
        'user.time_zone_invalid',
        'validation.too_few_items',
      ]),
    );
  });
});
