// Reactions (UL-246) against a real Postgres. Run with `pnpm test:integration`; `pnpm test`
// skips this directory.
//
// The key properties: putting a reaction twice — one after the other or at the same moment —
// leaves one row and answers 200 both times; taking it back twice is just as quiet; the history
// page carries the chips with the count and the reader's own `mine`; a reader of a channel they
// cannot send to gets 403, a stranger to the channel 404.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GetMessagesResponse, MessageReactionsResponse } from '@app/contracts';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization, createChannel } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function addMessage(channelId: string) {
  return stand.prisma.message.create({
    data: {
      channelId,
      authorId: DEFAULT_AUTHOR_ID,
      clientMsgId: randomUUID(),
      body: 'ship it?',
      bodyText: 'ship it?',
      seq: 1,
    },
  });
}

async function addReader(channelId: string) {
  const channel = await stand.prisma.channel.findUniqueOrThrow({
    where: { id: channelId },
    select: { workspaceId: true, projectId: true },
  });
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'Second reader',
      email: `ul246-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId: channel.workspaceId, userId: user.id, role: 'MEMBER' },
  });
  await stand.prisma.projectMember.create({
    data: { projectId: channel.projectId!, userId: user.id, role: 'MEMBER' },
  });
  return user.id;
}

async function react(
  method: 'PUT' | 'DELETE',
  channelId: string,
  messageId: string,
  emoji: string,
  userId = DEFAULT_AUTHOR_ID,
) {
  const app = stand.apps[0]!;
  const url = `${await app.getUrl()}/api/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`;
  return fetch(url, { method, headers: { authorization: await authorization(app, userId) } });
}

async function history(channelId: string, userId = DEFAULT_AUTHOR_ID) {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/channels/${channelId}/messages`, {
    headers: { authorization: await authorization(app, userId) },
  });
  expect(response.status).toBe(200);
  return GetMessagesResponse.parse(await response.json()).messages;
}

describe('reactions (UL-246)', () => {
  it('puts a reaction once however often it is sent, and answers 200 each time', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await addMessage(channelId);

    const first = await react('PUT', channelId, message.id, '👍');
    const second = await react('PUT', channelId, message.id, '👍');

    expect([first.status, second.status]).toEqual([200, 200]);
    const expected = { messageId: message.id, reactions: [{ emoji: '👍', count: 1, mine: true }] };
    expect(MessageReactionsResponse.parse(await first.json())).toEqual(expected);
    expect(MessageReactionsResponse.parse(await second.json())).toEqual(expected);
    expect(await stand.prisma.reaction.count({ where: { messageId: message.id } })).toBe(1);
  });

  it('keeps one row when parallel requests race (a double click)', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await addMessage(channelId);

    const answers = await Promise.all(
      Array.from({ length: 8 }, () => react('PUT', channelId, message.id, '🎉')),
    );

    expect(answers.map((answer) => answer.status)).toEqual(Array(8).fill(200));
    expect(await stand.prisma.reaction.count({ where: { messageId: message.id } })).toBe(1);
  });

  it('takes a reaction back, and a repeated take-back is a quiet 200', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await addMessage(channelId);
    await react('PUT', channelId, message.id, '👍');

    const first = await react('DELETE', channelId, message.id, '👍');
    const second = await react('DELETE', channelId, message.id, '👍');

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(MessageReactionsResponse.parse(await second.json()).reactions).toEqual([]);
    expect(await stand.prisma.reaction.count({ where: { messageId: message.id } })).toBe(0);
  });

  it('tells skin tones apart: 👍 and 👍🏽 are two chips', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await addMessage(channelId);

    await react('PUT', channelId, message.id, '👍');
    const answer = await react('PUT', channelId, message.id, '👍🏽');

    expect(MessageReactionsResponse.parse(await answer.json()).reactions).toEqual([
      { emoji: '👍', count: 1, mine: true },
      { emoji: '👍🏽', count: 1, mine: true },
    ]);
  });

  it('shows the chips in the history with the count and the reader’s own mark', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await addMessage(channelId);
    const plain = await stand.prisma.message.create({
      data: {
        channelId,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUID(),
        body: 'no reactions here',
        bodyText: 'no reactions here',
        seq: 2,
      },
    });
    const reader = await addReader(channelId);
    await react('PUT', channelId, message.id, '🚀');
    await react('PUT', channelId, message.id, '🚀', reader);
    await react('PUT', channelId, message.id, '👀', reader);

    const authorView = await history(channelId);
    expect(authorView.find((m) => m.id === message.id)?.reactions).toEqual([
      { emoji: '🚀', count: 2, mine: true },
      { emoji: '👀', count: 1, mine: false },
    ]);
    expect(authorView.find((m) => m.id === plain.id)).not.toHaveProperty('reactions');

    const readerView = await history(channelId, reader);
    expect(readerView.find((m) => m.id === message.id)?.reactions).toEqual([
      { emoji: '🚀', count: 2, mine: true },
      { emoji: '👀', count: 1, mine: true },
    ]);
  });

  it('hides the chips of a tombstone and refuses new ones with 404', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await addMessage(channelId);
    await react('PUT', channelId, message.id, '👍');
    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date(), body: '', bodyText: '' },
    });

    const [row] = await history(channelId);
    expect(row).not.toHaveProperty('reactions');
    const answer = await react('PUT', channelId, message.id, '🎉');
    expect(answer.status).toBe(404);
    expect(await answer.json()).toMatchObject({ code: 'message.not_found' });
  });

  it('refuses reactions on a thread reply with 404 and stores nothing (UL-242)', async () => {
    const channelId = await createChannel(stand.prisma);
    const root = await addMessage(channelId);
    const reply = await stand.prisma.message.create({
      data: {
        channelId,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUID(),
        body: 'a reply',
        bodyText: 'a reply',
        parentId: root.id,
        threadSeq: 1,
      },
    });

    for (const method of ['PUT', 'DELETE'] as const) {
      const answer = await react(method, channelId, reply.id, '👍');
      expect(answer.status).toBe(404);
      expect(await answer.json()).toMatchObject({ code: 'message.not_found' });
    }
    expect(await stand.prisma.reaction.count({ where: { messageId: reply.id } })).toBe(0);
  });

  it('is 403 in an archived channel and 404 for someone outside the channel', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await addMessage(channelId);
    expect((await react('PUT', channelId, message.id, '🎉')).status).toBe(200);
    const stranger = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'Stranger',
        email: 'ul246-stranger@users.invalid',
        passwordHash: '!',
      },
    });

    for (const method of ['PUT', 'DELETE'] as const) {
      const outside = await react(method, channelId, message.id, '🎉', stranger.id);
      expect(outside.status).toBe(404);
      expect(await outside.json()).toMatchObject({ code: 'channel.not_found' });
    }

    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date('2026-12-01T00:00:00.000Z') },
    });
    for (const [method, emoji] of [
      ['PUT', '👍'],
      ['DELETE', '🎉'],
    ] as const) {
      const archived = await react(method, channelId, message.id, emoji);
      expect(archived.status).toBe(403);
      expect(await archived.json()).toMatchObject({ code: 'message.react_forbidden' });
    }
    expect(await stand.prisma.reaction.findMany({ select: { userId: true, emoji: true } })).toEqual(
      [{ userId: DEFAULT_AUTHOR_ID, emoji: '🎉' }],
    );
  });

  it('is 400 for something that is not one emoji, and 404 for a message of another channel', async () => {
    const channelId = await createChannel(stand.prisma);
    const otherChannelId = await createChannel(stand.prisma);
    const message = await addMessage(channelId);

    expect((await react('PUT', channelId, message.id, 'thumbsup')).status).toBe(400);
    for (const method of ['PUT', 'DELETE'] as const) {
      const elsewhere = await react(method, otherChannelId, message.id, '👍');
      expect(elsewhere.status).toBe(404);
      expect(await elsewhere.json()).toMatchObject({ code: 'message.not_found' });
    }
  });
});
