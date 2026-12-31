// UL-373: answering a standup. A project member's answer is one reply in the day's thread;
// sending again rewrites it. Nobody outside the project answers, whatever their workspace role.
// Run with `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  mentionToken,
  StandupAnswerSchema,
  StandupRunDetailSchema,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  ThreadReplyChangedEvent,
  ThreadReplyNewEvent,
} from '@app/contracts';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { StandupRunRepository } from '../../src/modules/standups/standup-run.repository.js';
import { recordEvents } from './support/events.js';
import { authorization, deleteReply, patchReply, postReply } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });

const DAY = '2026-12-10';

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

async function openDay(configId: string, at: string) {
  const runs = new StandupRunRepository(stand.prisma as unknown as PrismaService);
  const opened = await runs.openRun(configId, new Date(at));
  expect(opened.status).toBe('created');
}

/** A project with a standup of two questions in its public channel, the day of 10 December open. */
async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const admin = await user('admin', unique);
  const member = await user('member', unique);
  const owner = await user('owner', unique);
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
          { userId: owner.id, role: 'OWNER' },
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
  await openDay(config.id, `${DAY}T09:00:00.000Z`);
  const run = await stand.prisma.standupRun.findFirstOrThrow({ where: { configId: config.id } });
  const [done, blocked] = run.questions as { id: string; text: string }[];

  return {
    slug,
    project,
    admin,
    member,
    owner,
    outsider,
    stranger,
    channel,
    configId: config.id,
    rootId: run.threadRootId!,
    done: done!.id,
    blocked: blocked!.id,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Base = { messageId: string; version: number } | null;

async function call(f: Fixture, userId: string, path: string, body?: unknown, instance = 0) {
  const app = stand.apps[instance]!;
  return fetch(`${await app.getUrl()}/api/workspaces/${f.slug}/projects/WEB/standup/${path}`, {
    method: body === undefined ? 'GET' : 'PUT',
    headers: {
      authorization: await authorization(app, userId),
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function submit(
  f: Fixture,
  userId: string,
  answers: { questionId: string; text: string }[],
  { day = DAY, instance = 0, base = null as Base } = {},
) {
  return call(f, userId, `runs/${day}/answer`, { answers, base }, instance);
}

async function getDay(f: Fixture, userId: string, day = DAY) {
  const response = await call(f, userId, `runs/${day}`);
  expect(response.status).toBe(200);
  return StandupRunDetailSchema.parse(await response.json());
}

const replies = (rootId: string) =>
  stand.prisma.message.findMany({ where: { parentId: rootId }, orderBy: { threadSeq: 'asc' } });

const replyCount = async (rootId: string) =>
  (await stand.prisma.message.findUniqueOrThrow({ where: { id: rootId } })).replyCount;

async function expectRefusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ code });
}

async function expectNothingWritten(f: Fixture) {
  expect(await replies(f.rootId)).toEqual([]);
  expect(await replyCount(f.rootId)).toBe(0);
  expect(await stand.prisma.standupAnswer.count()).toBe(0);
}

describe('PUT …/standup/runs/:localDate/answer (UL-373)', () => {
  it(
    'posts the answer as a reply and rewrites it when sent again',
    async () => {
      const f = await fixture();
      const reader = await stand.connect(stand.apps[1]!, 'reader', { as: f.admin.id });
      const posted = recordEvents(reader, THREAD_REPLY_NEW_EVENT, ThreadReplyNewEvent.parse);
      const updated = recordEvents(
        reader,
        THREAD_REPLY_UPDATED_EVENT,
        ThreadReplyChangedEvent.parse,
      );

      const first = await submit(f, f.member.id, [
        { questionId: f.blocked, text: 'Nothing' },
        { questionId: f.done, text: '  Closed WEB-1 ' },
      ]);
      expect(first.status).toBe(200);
      const answer = StandupAnswerSchema.parse(await first.json());
      expect(answer.answers).toEqual([
        { questionId: f.done, text: 'Closed WEB-1' },
        { questionId: f.blocked, text: 'Nothing' },
      ]);
      const [reply, ...others] = await replies(f.rootId);
      expect(others).toEqual([]);
      expect(reply).toMatchObject({
        id: answer.messageId,
        authorId: f.member.id,
        kind: 'STANDUP',
        threadSeq: 1,
        version: 1,
        body: '**What did you do?**\n\n> Closed WEB-1\n\n**What is blocking you?**\n\n> Nothing',
      });
      expect(await replyCount(f.rootId)).toBe(1);
      await posted.waitForCount(1);
      expect(posted.events[0]).toMatchObject({
        reply: { id: answer.messageId },
        thread: { replyCount: 1 },
      });
      expect(await getDay(f, f.member.id)).toMatchObject({
        canAnswer: true,
        answerCount: 1,
        myAnswer: answer,
      });
      expect((await getDay(f, f.admin.id)).myAnswer).toBeNull();

      expect(answer).toMatchObject({ version: 1, editedInThread: false });

      const second = await submit(f, f.member.id, [{ questionId: f.done, text: 'Closed WEB-2' }], {
        base: { messageId: answer.messageId, version: 1 },
      });
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ messageId: answer.messageId });
      expect(await replies(f.rootId)).toMatchObject([
        { id: answer.messageId, version: 2, body: '**What did you do?**\n\n> Closed WEB-2' },
      ]);
      expect(await replyCount(f.rootId)).toBe(1);
      await updated.waitForCount(1);
      expect(updated.events[0]).toMatchObject({ reply: { id: answer.messageId, version: 2 } });

      // The same answer once more (a double click, a lost response) writes and announces nothing.
      const again = await submit(f, f.member.id, [{ questionId: f.done, text: 'Closed WEB-2' }]);
      expect(again.status).toBe(200);
      expect(await replies(f.rootId)).toMatchObject([{ version: 2 }]);
      // A control event: an update for the repeat would arrive before it.
      expect((await submit(f, f.admin.id, [{ questionId: f.done, text: 'Me too' }])).status).toBe(
        200,
      );
      await posted.waitForCount(2);
      expect(updated.events).toHaveLength(1);
      expect(await stand.prisma.standupAnswer.count()).toBe(2);
    },
    caseTimeout(3),
  );

  it('takes a message deleted without its row, as an older replica deletes it, for no answer', async () => {
    const f = await fixture();
    const send = (text: string) => submit(f, f.member.id, [{ questionId: f.done, text }]);
    const first = StandupAnswerSchema.parse(await (await send('one')).json());
    await stand.prisma.message.update({
      where: { id: first.messageId },
      data: { body: '', bodyText: '', deletedAt: new Date() },
    });

    expect((await getDay(f, f.member.id)).myAnswer).toBeNull();
    const again = await send('one');
    expect(again.status).toBe(200);
    expect(StandupAnswerSchema.parse(await again.json()).messageId).not.toBe(first.messageId);
    expect(await stand.prisma.standupAnswer.count()).toBe(1);
  });

  it('keeps one message when the same answer is sent twice at once', async () => {
    const f = await fixture();

    const responses = await Promise.all(
      [0, 1].map((instance) =>
        submit(f, f.member.id, [{ questionId: f.done, text: 'same' }], { instance }),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await replies(f.rootId)).toMatchObject([{ version: 1 }]);
    expect(await replyCount(f.rootId)).toBe(1);
    expect(await stand.prisma.standupAnswer.count()).toBe(1);
  });

  it('refuses to overwrite an answer the sender has not seen', async () => {
    const f = await fixture();
    const send = (text: string, base: Base = null) =>
      submit(f, f.member.id, [{ questionId: f.done, text }], { base });
    const first = await send('from one tab');
    expect(first.status).toBe(200);
    const seen = { messageId: StandupAnswerSchema.parse(await first.json()).messageId, version: 1 };

    // Another tab, still without an answer on screen.
    await expectRefusal(await send('from another'), 409, 'standup.answer_changed');
    expect(await replies(f.rootId)).toMatchObject([
      { body: '**What did you do?**\n\n> from one tab', version: 1 },
    ]);

    // The first response was lost and the form sends again: nothing to overwrite.
    const repeated = await send('from one tab');
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toMatchObject({ version: 1 });
    expect((await send('seen', seen)).status).toBe(200);
    const repeatedRewrite = await send('seen', seen);
    expect(repeatedRewrite.status).toBe(200);
    expect(await repeatedRewrite.json()).toMatchObject({ version: 2 });
  });

  it('accepts only one of two different first answers sent at once', async () => {
    const f = await fixture();

    const responses = await Promise.all(
      [0, 1].map((instance) =>
        submit(f, f.member.id, [{ questionId: f.done, text: String(instance) }], { instance }),
      ),
    );

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await replies(f.rootId)).toHaveLength(1);
    expect(await stand.prisma.standupAnswer.count()).toBe(1);
  });

  it('does not overwrite an answer that was edited in the thread', async () => {
    const f = await fixture();
    const first = StandupAnswerSchema.parse(
      await (await submit(f, f.member.id, [{ questionId: f.done, text: 'one' }])).json(),
    );
    const edited = await patchReply(
      stand.apps[0]!,
      f.channel.id,
      f.rootId,
      first.messageId,
      'by hand',
      first.version,
      f.member.id,
    );
    expect(edited.status).toBe(200);
    expect((await getDay(f, f.member.id)).myAnswer).toMatchObject({
      version: 2,
      editedInThread: true,
      answers: first.answers,
    });

    const stale = await submit(f, f.member.id, [{ questionId: f.done, text: 'two' }], {
      base: { messageId: first.messageId, version: 1 },
    });
    await expectRefusal(stale, 409, 'standup.answer_changed');
    expect(await replies(f.rootId)).toMatchObject([{ body: 'by hand', version: 2 }]);

    const informed = await submit(f, f.member.id, [{ questionId: f.done, text: 'two' }], {
      base: { messageId: first.messageId, version: 2 },
    });
    expect(informed.status).toBe(200);
    expect(await informed.json()).toMatchObject({ version: 3, editedInThread: false });
  });

  it.each(['the author', 'a moderator'])(
    'erases the answer when %s deletes its message, and takes a new one',
    async (who) => {
      const f = await fixture();
      const first = StandupAnswerSchema.parse(
        await (await submit(f, f.member.id, [{ questionId: f.done, text: 'one' }])).json(),
      );
      const removed = await deleteReply(
        stand.apps[0]!,
        f.channel.id,
        f.rootId,
        first.messageId,
        who === 'the author' ? f.member.id : f.admin.id,
      );
      expect(removed.status).toBe(200);
      expect(await stand.prisma.standupAnswer.count()).toBe(0);
      expect((await getDay(f, f.member.id)).myAnswer).toBeNull();

      const old = { messageId: first.messageId, version: first.version };
      const stale = await submit(f, f.member.id, [{ questionId: f.done, text: 'two' }], {
        base: old,
      });
      await expectRefusal(stale, 409, 'standup.answer_changed');

      const response = await submit(f, f.member.id, [{ questionId: f.done, text: 'two' }]);

      expect(response.status).toBe(200);
      const second = StandupAnswerSchema.parse(await response.json());
      expect(second.messageId).not.toBe(first.messageId);
      expect(await replies(f.rootId)).toMatchObject([
        { id: first.messageId, body: '' },
        { id: second.messageId, threadSeq: 2, kind: 'STANDUP' },
      ]);
      expect(await stand.prisma.standupAnswer.count()).toBe(1);

      // The new answer is at version 1 too: the deleted one still must not overwrite it.
      expect(second.version).toBe(first.version);
      const overwrite = await submit(f, f.member.id, [{ questionId: f.done, text: 'three' }], {
        base: old,
      });
      await expectRefusal(overwrite, 409, 'standup.answer_changed');
      expect(await replies(f.rootId)).toMatchObject([{ body: '' }, { version: 1 }]);
    },
  );

  it('mentions nobody, sent or edited in the thread (UL-841)', async () => {
    const f = await fixture();
    const body = `with ${mentionToken(f.admin.id)}`;
    const answer = StandupAnswerSchema.parse(
      await (await submit(f, f.member.id, [{ questionId: f.done, text: body }])).json(),
    );
    const edited = await patchReply(
      stand.apps[0]!,
      f.channel.id,
      f.rootId,
      answer.messageId,
      `${body} again`,
      answer.version,
      f.member.id,
    );
    expect(edited.status).toBe(200);

    expect(await stand.prisma.mention.count()).toBe(0);
    // No notification: only the two events of the AI search index (UL-392).
    const events = await stand.prisma.outbox.findMany({ select: { type: true, payload: true } });
    const event = { type: 'ai.index.standup_answer', payload: { messageId: answer.messageId } };
    expect(events).toEqual([event, event]);
  });

  it('leaves ordinary replies next to the answers as they were', async () => {
    const f = await fixture();
    expect((await submit(f, f.member.id, [{ questionId: f.done, text: 'one' }])).status).toBe(200);

    const reply = await postReply(
      stand.apps[0]!,
      f.channel.id,
      f.rootId,
      'thanks',
      undefined,
      f.member.id,
    );

    expect(reply.status).toBe(201);
    expect(await replies(f.rootId)).toMatchObject([
      { kind: 'STANDUP', threadSeq: 1 },
      { kind: 'USER', threadSeq: 2, body: 'thanks' },
    ]);
  });

  it('refuses anyone who is not a member of the project', async () => {
    const f = await fixture();
    const answers = [{ questionId: f.done, text: 'hello' }];

    // A workspace owner sees the project and its standup, but has no answer of their own.
    await expectRefusal(await submit(f, f.owner.id, answers), 403, 'standup.answer_forbidden');
    for (const userId of [f.outsider.id, f.stranger.id]) {
      await expectRefusal(await submit(f, userId, answers), 404, 'project.not_found');
    }
    await stand.prisma.projectMember.delete({
      where: { projectId_userId: { projectId: f.project.id, userId: f.member.id } },
    });
    await expectRefusal(await submit(f, f.member.id, answers), 404, 'project.not_found');

    await expectNothingWritten(f);
  });

  it('refuses answers that do not fit the day', async () => {
    const f = await fixture();

    for (const answers of [
      [{ questionId: randomUUID(), text: 'x' }],
      [
        { questionId: f.done, text: 'x' },
        { questionId: f.done, text: 'y' },
      ],
    ]) {
      await expectRefusal(await submit(f, f.member.id, answers), 400, 'validation.failed');
    }
    // Each answer is within its own limit; together they are longer than a message may be.
    const long = await submit(f, f.member.id, [
      { questionId: f.done, text: 'a'.repeat(2000) },
      { questionId: f.blocked, text: 'b'.repeat(2000) },
    ]);
    expect(long.status).toBe(400);
    expect(await long.json()).toMatchObject({
      issues: [{ path: 'answers', code: 'standup.answer_too_long' }],
    });
    await expectRefusal(
      await submit(f, f.member.id, [{ questionId: f.done, text: 'x' }], { day: '2026-12-11' }),
      404,
      'standup.run_not_found',
    );

    await expectNothingWritten(f);
  });

  it('takes no answer once the channel is archived or closed to the member', async () => {
    const f = await fixture();
    const answers = [{ questionId: f.done, text: 'hello' }];
    await stand.prisma.channel.update({
      where: { id: f.channel.id },
      data: { archivedAt: new Date() },
    });
    await expectRefusal(await submit(f, f.member.id, answers), 409, 'standup.answer_unavailable');
    expect((await getDay(f, f.member.id)).canAnswer).toBe(false);

    await stand.prisma.channel.update({
      where: { id: f.channel.id },
      data: { archivedAt: null, type: 'PRIVATE' },
    });
    await expectRefusal(await submit(f, f.member.id, answers), 409, 'standup.answer_unavailable');
    expect(await getDay(f, f.member.id)).toMatchObject({
      canAnswer: false,
      threadRootId: null,
      myAnswer: null,
    });

    await expectNothingWritten(f);
  });

  it('files an answer under the day of the standup time zone, a late one too', async () => {
    const f = await fixture();
    await stand.prisma.standupConfig.update({
      where: { id: f.configId },
      data: { tz: 'Asia/Vladivostok' },
    });
    // 09:00 in Vladivostok (UTC+10) on 11 December is still 10 December in UTC.
    await openDay(f.configId, '2026-12-10T23:00:00.000Z');
    const next = await getDay(f, f.member.id, '2026-12-11');

    const today = await submit(f, f.member.id, [{ questionId: f.done, text: 'eleventh' }], {
      day: '2026-12-11',
    });
    const late = await submit(f, f.member.id, [{ questionId: f.done, text: 'tenth' }]);

    expect([today.status, late.status]).toEqual([200, 200]);
    expect(await replies(next.threadRootId!)).toMatchObject([
      { body: '**What did you do?**\n\n> eleventh' },
    ]);
    expect(await replies(f.rootId)).toMatchObject([{ body: '**What did you do?**\n\n> tenth' }]);
    expect(await stand.prisma.standupAnswer.count()).toBe(2);
  });
});

describe('who has answered a standup day (UL-374)', () => {
  const person = ({ id, name }: { id: string; name: string }) => ({ id, name });
  const leaveProject = (f: Fixture, userId: string) =>
    stand.prisma.projectMember.delete({
      where: { projectId_userId: { projectId: f.project.id, userId } },
    });
  const answerAs = async (f: Fixture, userId: string) => {
    const response = await submit(f, userId, [{ questionId: f.done, text: 'done' }]);
    expect(response.status).toBe(200);
    return StandupAnswerSchema.parse(await response.json());
  };

  it('moves a member from pending to answered, by the time of the answer', async () => {
    const f = await fixture();
    expect((await getDay(f, f.member.id)).participation).toEqual({
      answered: [],
      pending: [person(f.admin), person(f.member)],
    });

    await answerAs(f, f.member.id);
    expect((await getDay(f, f.admin.id)).participation).toEqual({
      answered: [person(f.member)],
      pending: [person(f.admin)],
    });

    await answerAs(f, f.admin.id);
    expect((await getDay(f, f.member.id)).participation).toEqual({
      answered: [person(f.member), person(f.admin)],
      pending: [],
    });
  });

  it('keeps an edited answer, drops a deleted one and does not count a plain reply', async () => {
    const f = await fixture();
    const app = stand.apps[0]!;
    const { messageId } = await answerAs(f, f.member.id);
    const chat = await postReply(app, f.channel.id, f.rootId, 'hi', undefined, f.admin.id);
    expect(chat.status).toBe(201);
    const edited = await patchReply(
      app,
      f.channel.id,
      f.rootId,
      messageId,
      'by hand',
      1,
      f.member.id,
    );
    expect(edited.status).toBe(200);
    expect((await getDay(f, f.member.id)).participation).toEqual({
      answered: [person(f.member)],
      pending: [person(f.admin)],
    });

    // As an older replica deletes it: the message only, the answer's row stays.
    await stand.prisma.message.update({
      where: { id: messageId },
      data: { deletedAt: new Date() },
    });
    expect((await getDay(f, f.member.id)).participation?.answered).toEqual([]);
    await stand.prisma.message.update({ where: { id: messageId }, data: { deletedAt: null } });

    const removed = await deleteReply(app, f.channel.id, f.rootId, messageId, f.member.id);
    expect(removed.status).toBe(200);
    expect((await getDay(f, f.member.id)).participation).toEqual({
      answered: [],
      pending: [person(f.admin), person(f.member)],
    });
  });

  it('follows the project: a leaver stays only with an answer, a deactivated member is not awaited', async () => {
    const f = await fixture();
    await answerAs(f, f.member.id);
    await leaveProject(f, f.member.id);
    await stand.prisma.projectMember.create({
      data: { projectId: f.project.id, userId: f.outsider.id, role: 'MEMBER' },
    });
    expect((await getDay(f, f.admin.id)).participation).toEqual({
      answered: [person(f.member)],
      pending: [person(f.admin), person(f.outsider)],
    });

    await stand.prisma.user.update({
      where: { id: f.outsider.id },
      data: { deactivatedAt: new Date() },
    });
    expect((await getDay(f, f.admin.id)).participation?.pending).toEqual([person(f.admin)]);
  });

  it('names nobody to a reader outside the channel or the project', async () => {
    const f = await fixture();
    await answerAs(f, f.member.id);
    for (const userId of [f.outsider.id, f.stranger.id]) {
      await expectRefusal(await call(f, userId, `runs/${DAY}`), 404, 'project.not_found');
    }
    // A workspace owner sees the project, but not the channels of a project they are not in.
    expect((await getDay(f, f.owner.id)).participation).toBeNull();

    await stand.prisma.channel.update({
      where: { id: f.channel.id },
      data: { type: 'PRIVATE', members: { create: { userId: f.admin.id, role: 'ADMIN' } } },
    });

    const response = await call(f, f.member.id, `runs/${DAY}`);
    const text = await response.text();
    expect(StandupRunDetailSchema.parse(JSON.parse(text)).participation).toBeNull();
    expect(text).not.toContain(f.admin.name);
    expect((await getDay(f, f.admin.id)).participation?.answered).toEqual([person(f.member)]);
  });
});
