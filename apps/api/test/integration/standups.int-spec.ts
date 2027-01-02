import { randomUUID } from 'node:crypto';
import {
  HttpErrorResponse,
  StandupSettingsResponseSchema,
  StandupVersionConflictResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { StandupsRepository } from '../../src/modules/standups/standups.repository.js';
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

describe('two admins change the standup settings (UL-1042)', () => {
  const texts = ['Что сделал?', 'Что планируешь?', 'Что мешает?'];
  const schedule = { localTime: '10:00', days: [1, 2, 3, 4, 5], tz: 'Europe/Moscow' };

  async function configured() {
    const made = await fixture();
    const { slug, people, channels } = made;
    const first = await putSettings(slug, people.projectAdmin.id, settings(channels.daily.id));
    expect(first.status).toBe(200);
    const config = async () =>
      (
        await stand.prisma.standupConfig.findMany({
          where: { projectId: made.project.id },
          omit: { updatedAt: true, updatedById: true },
        })
      )[0];
    return { ...made, config };
  }

  it('changes only what is sent, and keeps what a colleague has saved meanwhile', async () => {
    const { slug, people, config } = await configured();
    const before = await config();

    const theirs = await putSettings(slug, people.workspaceAdmin.id, {
      enabled: false,
      expected: { enabled: [true] },
    });
    const mine = await putSettings(slug, people.projectAdmin.id, {
      ...schedule,
      localTime: '11:00',
      expected: { schedule: [{ ...schedule, days: [5, 4, 3, 2, 1] }] },
    });

    expect([theirs.status, mine.status]).toEqual([200, 200]);
    expect(StandupSettingsResponseSchema.parse(await mine.json()).config).toMatchObject({
      enabled: false,
      localTime: '11:00',
    });
    expect(await config()).toEqual({ ...before, enabled: false, localTime: '11:00' });
  });

  it.each([
    ['questions', { questions: [{ text: 'Моё?' }], expected: { questions: [texts] } }],
    ['schedule', { ...schedule, tz: 'UTC', expected: { schedule: [schedule] } }],
    ['the switch', { enabled: false, expected: { enabled: [false] } }],
    [
      'one part of two',
      { enabled: false, questions: [{ text: 'Моё?' }], expected: { questions: [texts] } },
    ],
  ])('saves nothing over what the person has not seen: %s', async (_part, body) => {
    const { slug, people, channels, config } = await configured();
    const theirs = {
      questions: [{ text: 'Их вопрос?' }],
      localTime: '12:00',
      days: [1],
      tz: 'Asia/Tokyo',
    };
    expect((await putSettings(slug, people.workspaceAdmin.id, theirs)).status).toBe(200);
    const before = await config();

    const response = await putSettings(slug, people.projectAdmin.id, body);

    expect(response.status).toBe(409);
    const conflict = StandupVersionConflictResponseSchema.parse(await response.json());
    expect(conflict.settings).toMatchObject({
      config: {
        ...theirs,
        channelId: channels.daily.id,
        questions: [{ text: 'Их вопрос?' }],
        enabled: true,
      },
      canManage: true,
    });
    expect(await config()).toEqual(before);
  });

  it('takes a save sent again after its answer was lost, and keeps the ids', async () => {
    const { slug, people, config } = await configured();
    const body = {
      questions: [{ text: 'Новый?' }, { text: texts[0] }],
      expected: { questions: [texts] },
    };
    expect((await putSettings(slug, people.projectAdmin.id, body)).status).toBe(200);
    const saved = await config();

    expect((await putSettings(slug, people.projectAdmin.id, body)).status).toBe(200);
    expect(await config()).toEqual(saved);
  });

  it('lets exactly one of two saves at the same moment win', async () => {
    const { slug, people, config } = await configured();
    let seen = '10:00';
    for (let round = 0; round < 5; round += 1) {
      const times = [`0${String(round)}:01`, `0${String(round)}:02`];
      const answers = await Promise.all(
        [people.projectAdmin, people.workspaceAdmin].map(({ id }, index) =>
          putSettings(slug, id, {
            ...schedule,
            localTime: times[index],
            expected: { schedule: [{ ...schedule, localTime: seen }] },
          }),
        ),
      );
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
      seen = times[answers.findIndex(({ status }) => status === 200)]!;
      expect(await config()).toMatchObject({ localTime: seen });
    }
  });

  it('lets one of two first saves win when both have seen no settings', async () => {
    const { slug, project, people, channels } = await fixture();
    const nothing = { enabled: [], channelId: [], schedule: [], questions: [] };
    const answers = await Promise.all(
      [people.projectAdmin, people.workspaceAdmin].map(({ id }, index) =>
        putSettings(
          slug,
          id,
          settings(channels.daily.id, { localTime: `1${String(index)}:30`, expected: nothing }),
        ),
      ),
    );
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await stand.prisma.standupConfig.count({ where: { projectId: project.id } })).toBe(1);
  });

  it('names what a first save lacks', async () => {
    const { slug, project, people } = await fixture();
    const response = await putSettings(slug, people.projectAdmin.id, { enabled: true });
    expect(response.status).toBe(400);
    const { issues } = ValidationErrorResponse.parse(await response.json());
    expect(issues.map(({ path, code }) => [path, code])).toEqual(
      ['channelId', 'questions', 'localTime', 'days', 'tz'].map((path) => [
        path,
        'validation.required',
      ]),
    );
    expect(await stand.prisma.standupConfig.count({ where: { projectId: project.id } })).toBe(0);
  });

  it('tells nobody without the right what is stored, whatever they expect', async () => {
    const { slug, people, config } = await configured();
    const before = await config();
    const body = { enabled: false, expected: { enabled: [false] } };
    for (const [person, status] of [
      [people.projectMember, 403],
      [people.outsider, 404],
    ] as const) {
      const response = await putSettings(slug, person.id, body);
      expect(response.status).toBe(status);
      expect(await response.json()).not.toHaveProperty('settings');
    }
    expect(await config()).toEqual(before);
  });

  it('compares nothing for somebody whose right went after the first check', async () => {
    const { project, people, config } = await configured();
    const before = await config();
    const repository = new StandupsRepository(
      stand.prisma as unknown as ConstructorParameters<typeof StandupsRepository>[0],
    );
    const save = (userId: string) =>
      repository.saveConfig(
        project.workspaceId,
        project.id,
        userId,
        { enabled: false, expected: { enabled: [false] } },
        () => false,
      );
    expect(await save(people.projectMember.id)).toEqual({ status: 'forbidden' });
    expect(await save(people.workspaceAdmin.id)).toEqual({ status: 'not_found' });
    expect(await config()).toEqual(before);
  });

  it('says nothing of a stored channel hidden from the admin: any save asks for another', async () => {
    const { slug, people, channels, config } = await configured();
    await stand.prisma.channel.update({
      where: { id: channels.daily.id },
      data: { type: 'PRIVATE' },
    });
    const other = await stand.prisma.channel.create({
      data: {
        workspaceId: channels.daily.workspaceId,
        projectId: channels.daily.projectId,
        type: 'PUBLIC',
        name: 'another',
        createdById: people.projectAdmin.id,
      },
    });
    const { id } = people.projectAdmin;

    const withoutChannel = await putSettings(slug, id, { enabled: false });
    expect(withoutChannel.status).toBe(400);
    expect(ValidationErrorResponse.parse(await withoutChannel.json()).issues).toEqual([
      expect.objectContaining({ path: 'channelId', code: 'standup.channel_invalid' }),
    ]);

    // A conflict about something else hides the channel too.
    const conflict = await putSettings(slug, id, {
      channelId: other.id,
      enabled: false,
      expected: { channelId: [randomUUID()], enabled: [false] },
    });
    expect(conflict.status).toBe(409);
    const text = await conflict.text();
    expect(JSON.parse(text)).toMatchObject({ settings: { config: { channelId: null } } });
    for (const trace of [channels.daily.id, channels.daily.name]) expect(text).not.toContain(trace);

    // Whatever was expected of it, the answer is the same: nothing is learnt by trying ids.
    const saved = await putSettings(slug, id, {
      channelId: other.id,
      expected: { channelId: [randomUUID()] },
    });
    expect(saved.status).toBe(200);
    expect(await config()).toMatchObject({ channelId: other.id, enabled: true });
  });
});
