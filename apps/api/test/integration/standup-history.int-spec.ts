// UL-375: the standup history of a project. Any project member pages through the days, newest
// first; someone outside the project gets 404; what a day's thread holds stays behind the
// channel's own read check.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { StandupRunRepository } from '../../src/modules/standups/standup-run.repository.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function user(label: string, unique: string) {
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: `${label}-${unique.slice(0, 6)}`,
      email: `${label}-${unique}@example.test`,
      passwordHash: '!',
    },
  });
}

/**
 * A project with a standup in its public channel, three days opened (8, 9 and 10 December, every
 * day of the week in UTC) and, on 10 December, three replies of which one is deleted.
 */
async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const admin = await user('admin', unique);
  const member = await user('member', unique);
  const outsider = await user('outsider', unique);
  const stranger = await user('stranger', unique);
  const slug = `it-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: {
        create: [
          { userId: admin.id, role: 'MEMBER' },
          { userId: member.id, role: 'MEMBER' },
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
          { userId: admin.id, role: 'ADMIN' },
          { userId: member.id, role: 'MEMBER' },
        ],
      },
    },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PUBLIC',
      name: `daily-${unique.slice(0, 8)}`,
      createdById: admin.id,
    },
  });

  const app = stand.apps[0]!;
  const saved = await fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/standup`, {
    method: 'PUT',
    headers: {
      authorization: await authorization(app, admin.id),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      channelId: channel.id,
      questions: [{ text: 'What did you do?' }, { text: 'What is blocking you?' }],
      localTime: '09:00',
      days: [1, 2, 3, 4, 5, 6, 7],
      tz: 'UTC',
      enabled: true,
    }),
  });
  expect(saved.status).toBe(200);
  const config = await stand.prisma.standupConfig.findUniqueOrThrow({
    where: { projectId: project.id },
  });

  const runs = new StandupRunRepository(stand.prisma as unknown as PrismaService);
  for (const day of ['2026-12-08', '2026-12-09', '2026-12-10']) {
    const result = await runs.openRun(config.id, new Date(`${day}T09:00:00.000Z`));
    expect(result.status).toBe('created');
  }
  const latest = await stand.prisma.standupRun.findFirstOrThrow({
    where: { configId: config.id, localDate: '2026-12-10' },
  });
  const rootId = latest.threadRootId!;
  for (const [index, author] of [admin, member, member].entries()) {
    await stand.prisma.message.create({
      data: {
        channelId: channel.id,
        authorId: author.id,
        clientMsgId: randomUUID(),
        body: `answer ${String(index)}`,
        bodyText: `answer ${String(index)}`,
        parentId: rootId,
        threadSeq: index + 1,
        deletedAt: index === 2 ? new Date() : null,
      },
    });
  }
  await stand.prisma.message.update({ where: { id: rootId }, data: { replyCount: 3 } });

  return { slug, admin, member, outsider, stranger, channel, rootId, configId: config.id };
}

async function get(slug: string, userId: string, path: string) {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/standup/${path}`, {
    headers: { authorization: await authorization(app, userId) },
  });
}

interface RunBody {
  localDate: string;
  questions: { id: string; text: string }[];
  channelId: string | null;
  threadRootId: string | null;
  answerCount: number | null;
}

describe('standup history (UL-375)', () => {
  it('pages the days newest first with their answer counts', async () => {
    const { slug, member, channel, rootId } = await fixture();

    const first = await get(slug, member.id, 'runs?limit=2');
    expect(first.status).toBe(200);
    const page = (await first.json()) as { runs: RunBody[]; nextBefore: string | null };
    expect(page.runs.map((run) => run.localDate)).toEqual(['2026-12-10', '2026-12-09']);
    expect(page.nextBefore).toBe('2026-12-09');
    expect(page.runs[0]).toMatchObject({
      channelId: channel.id,
      threadRootId: rootId,
      answerCount: 2,
    });
    expect(page.runs[1]).toMatchObject({ channelId: channel.id, answerCount: 0 });
    expect(page.runs[0]!.questions.map((question) => question.text)).toEqual([
      'What did you do?',
      'What is blocking you?',
    ]);

    const second = await get(slug, member.id, `runs?limit=2&before=${page.nextBefore!}`);
    expect(second.status).toBe(200);
    const rest = (await second.json()) as { runs: RunBody[]; nextBefore: string | null };
    expect(rest.runs.map((run) => run.localDate)).toEqual(['2026-12-08']);
    expect(rest.nextBefore).toBeNull();
  });

  it('opens one day and answers 404 for a day without a standup', async () => {
    const { slug, member, rootId } = await fixture();

    const day = await get(slug, member.id, 'runs/2026-12-10');
    expect(day.status).toBe(200);
    expect(await day.json()).toMatchObject({
      localDate: '2026-12-10',
      threadRootId: rootId,
      answerCount: 2,
    });

    const missing = await get(slug, member.id, 'runs/2026-12-11');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: 'standup.run_not_found' });
  });

  it('hides the history from anyone outside the project', async () => {
    const { slug, outsider, stranger } = await fixture();

    for (const userId of [outsider.id, stranger.id]) {
      for (const path of ['runs', 'runs/2026-12-10']) {
        const response = await get(slug, userId, path);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ code: 'project.not_found' });
      }
    }
  });

  it('keeps the thread of a channel the member cannot read out of the history', async () => {
    const { slug, member, channel } = await fixture();
    await stand.prisma.channel.update({ where: { id: channel.id }, data: { type: 'PRIVATE' } });

    const response = await get(slug, member.id, 'runs');
    expect(response.status).toBe(200);
    const page = (await response.json()) as { runs: RunBody[] };
    expect(page.runs).toHaveLength(3);
    for (const run of page.runs) {
      expect(run).toMatchObject({ channelId: null, threadRootId: null, answerCount: null });
      expect(run.questions).toHaveLength(2);
    }
  });

  it('dates a day by the standup time zone, not by UTC', async () => {
    const { slug, member, configId } = await fixture();
    await stand.prisma.standupConfig.update({
      where: { id: configId },
      data: { tz: 'Asia/Vladivostok' },
    });
    // 09:00 in Vladivostok (UTC+10) on 11 December is still 10 December in UTC.
    const runs = new StandupRunRepository(stand.prisma as unknown as PrismaService);
    const opened = await runs.openRun(configId, new Date('2026-12-10T23:00:00.000Z'));
    expect(opened).toMatchObject({ status: 'created', localDate: '2026-12-11' });

    const response = await get(slug, member.id, 'runs?limit=2');
    const page = (await response.json()) as { runs: RunBody[] };
    expect(page.runs.map((run) => run.localDate)).toEqual(['2026-12-11', '2026-12-10']);
    expect((await get(slug, member.id, 'runs/2026-12-11')).status).toBe(200);
  });

  it('rejects a malformed page query or date', async () => {
    const { slug, member } = await fixture();

    expect((await get(slug, member.id, 'runs?limit=0')).status).toBe(400);
    expect((await get(slug, member.id, 'runs?before=yesterday')).status).toBe(400);
    expect((await get(slug, member.id, 'runs/10-12-2026')).status).toBe(400);
    // A date the calendar does not have is a bad request, not a missing day.
    expect((await get(slug, member.id, 'runs/2026-02-30')).status).toBe(400);
    expect((await get(slug, member.id, 'runs?before=2026-02-30')).status).toBe(400);
  });
});
