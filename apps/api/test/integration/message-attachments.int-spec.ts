// Files sent with a message (UL-263) against a real Postgres. Run with `pnpm test:integration`.
//
// The key properties: the link is made in the send transaction; only the author's own READY file
// of this channel (or a completed image still waiting for its previews, UL-268), not yet attached,
// may go; one file never belongs to two messages; a retry with
// the same clientMsgId returns the stored message without a second link, also while the first copy
// of the send is still inside its transaction (UL-881); history carries the attachments; the database refuses an attachment with no owner or with two.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import {
  GetMessagesResponse,
  MENTION_NEW_EVENT,
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  MessageResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { recordEvents } from './support/events.js';
import { authorization, createChannel, getMessages } from './support/http.js';
import { raceUnderChannelLock, waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

function app(): INestApplication {
  const instance = stand.apps[0];
  if (!instance) throw new Error('the stand has no api instance');
  return instance;
}

async function send(
  channelId: string,
  payload: { body?: string; attachmentIds?: string[] },
  clientMsgId: string = randomUUIDv7(),
): Promise<Response> {
  const api = app();
  return fetch(`${await api.getUrl()}/api/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: await authorization(api) },
    body: JSON.stringify({ clientMsgId, ...payload }),
  });
}

/** A file row as `complete` leaves it, without touching S3: attaching never reads the object. */
async function storedFile(
  channelId: string,
  overrides: {
    uploaderId?: string;
    status?: 'PENDING' | 'READY' | 'REJECTED';
    mime?: string;
    completedAt?: Date;
  } = {},
) {
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  const id = randomUUIDv7();
  return stand.prisma.file.create({
    data: {
      id,
      workspaceId: channel.workspaceId,
      channelId,
      uploaderId: overrides.uploaderId ?? DEFAULT_AUTHOR_ID,
      storageKey: `ws/${channel.workspaceId}/ch/${channelId}/${id}/${randomUUID()}`,
      name: 'report.pdf',
      size: 1234,
      mime: overrides.mime ?? 'application/pdf',
      status: overrides.status ?? 'READY',
      completedAt: overrides.completedAt ?? null,
    },
  });
}

async function lastSeq(channelId: string): Promise<bigint> {
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  return channel.lastSeq;
}

describe('POST /channels/:id/messages with attachmentIds', () => {
  it('sends files with the message and lists them in history', async () => {
    const channelId = await createChannel(stand.prisma);
    const first = await storedFile(channelId);
    const second = await storedFile(channelId);

    const response = await send(channelId, { body: '', attachmentIds: [first.id, second.id] });
    expect(response.status).toBe(201);
    const message = MessageResponse.parse(await response.json());
    expect(message.body).toBe('');
    expect(message.attachments?.map((attachment) => attachment.fileId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(message.attachments?.[0]).toMatchObject({
      name: 'report.pdf',
      mime: 'application/pdf',
      size: 1234,
      status: 'READY',
      width: null,
      height: null,
    });

    const history = GetMessagesResponse.parse(await (await getMessages(app(), channelId)).json());
    expect(history.messages.at(-1)?.attachments).toHaveLength(2);
  });

  it('returns the stored message for a retry with the same key and files', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId);
    const key = randomUUIDv7();

    const first = MessageResponse.parse(
      await (await send(channelId, { body: 'hi', attachmentIds: [file.id] }, key)).json(),
    );
    const retry = await send(channelId, { body: 'hi', attachmentIds: [file.id] }, key);
    expect(retry.status).toBe(201);
    const again = MessageResponse.parse(await retry.json());
    expect(again.id).toBe(first.id);
    expect(again.attachments?.map((attachment) => attachment.fileId)).toEqual([file.id]);
    expect(await stand.prisma.attachment.count()).toBe(1);
  });

  it('never attaches one file to two messages', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId);
    expect((await send(channelId, { attachmentIds: [file.id] })).status).toBe(201);

    const second = await send(channelId, { body: 'again', attachmentIds: [file.id] });
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ code: 'message.attachment_invalid' });
  });

  it('never attaches one file twice when two sends race for it', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId);
    const statuses = (
      await Promise.all([
        send(channelId, { attachmentIds: [file.id] }),
        send(channelId, { attachmentIds: [file.id] }),
      ])
    ).map((response) => response.status);
    expect(statuses.sort()).toEqual([201, 400]);
    expect(await stand.prisma.attachment.count()).toBe(1);
  });

  it.each([
    ['someone else’s file', 'other-user'],
    ['a file still uploading', 'PENDING'],
    ['a rejected file', 'REJECTED'],
    ['a file of another channel', 'other-channel'],
    ['a missing file', 'missing'],
  ])('refuses %s, and sends nothing', async (_label, kind) => {
    const channelId = await createChannel(stand.prisma);
    let fileId: string;
    if (kind === 'other-user') {
      const other = await stand.prisma.user.create({
        data: {
          name: 'other',
          email: `other-${randomUUID()}@users.invalid`,
          passwordHash: '!',
          emailVerifiedAt: new Date(),
        },
      });
      fileId = (await storedFile(channelId, { uploaderId: other.id })).id;
    } else if (kind === 'PENDING' || kind === 'REJECTED') {
      fileId = (await storedFile(channelId, { status: kind })).id;
    } else if (kind === 'other-channel') {
      fileId = (await storedFile(await createChannel(stand.prisma))).id;
    } else {
      fileId = randomUUIDv7();
    }

    const response = await send(channelId, { body: 'with a file', attachmentIds: [fileId] });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'message.attachment_invalid' });
    expect(await lastSeq(channelId)).toBe(0n);
    expect(await stand.prisma.message.count({ where: { channelId } })).toBe(0);
  });

  it('sends an image whose previews are still being made, as PENDING (UL-268)', async () => {
    const channelId = await createChannel(stand.prisma);
    const image = await storedFile(channelId, {
      status: 'PENDING',
      mime: 'image/png',
      completedAt: new Date(),
    });

    const response = await send(channelId, { body: '', attachmentIds: [image.id] });
    expect(response.status).toBe(201);
    const message = MessageResponse.parse(await response.json());
    expect(message.attachments).toEqual([
      expect.objectContaining({ fileId: image.id, status: 'PENDING', width: null, height: null }),
    ]);
  });

  it('refuses a message with neither text nor files', async () => {
    const channelId = await createChannel(stand.prisma);
    const response = await send(channelId, { body: '', attachmentIds: [] });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'validation.failed' });
  });
});

/** A PUBLIC channel or a DM of the seeded author and one more person, who can read it. */
async function conversation(type: 'PUBLIC' | 'DM') {
  const reader = await stand.prisma.user.create({
    data: {
      name: 'reader',
      email: `reader-${randomUUID()}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    },
    select: { id: true },
  });
  const publicId = await createChannel(stand.prisma);
  const { workspaceId, projectId } = await stand.prisma.channel.findUniqueOrThrow({
    where: { id: publicId },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId, userId: reader.id, role: 'MEMBER' },
  });
  await stand.prisma.projectMember.create({
    data: { projectId: projectId!, userId: reader.id, role: 'MEMBER' },
  });
  if (type === 'PUBLIC') return { channelId: publicId, readerId: reader.id };
  const direct = await stand.prisma.channel.create({
    data: {
      type,
      workspaceId,
      createdById: DEFAULT_AUTHOR_ID,
      members: {
        create: [DEFAULT_AUTHOR_ID, reader.id].map((userId) => ({ userId, role: 'MEMBER' })),
      },
    },
  });
  return { channelId: direct.id, readerId: reader.id };
}

/** The same send as often as it is called: one key, one body, one session made beforehand. */
async function repeatable(
  channelId: string,
  payload: { clientMsgId: string; body: string; attachmentIds: string[] },
  userId = DEFAULT_AUTHOR_ID,
): Promise<() => Promise<Response>> {
  const url = `${await app().getUrl()}/api/channels/${channelId}/messages`;
  const headers = {
    'content-type': 'application/json',
    authorization: await authorization(app(), userId),
  };
  return () => fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
}

describe('a repeated send with files while the first is still in its transaction (UL-881)', () => {
  it.each(['PUBLIC', 'DM'] as const)(
    'answers the repeat in a %s channel with the one stored message',
    async (type) => {
      const { channelId, readerId } = await conversation(type);
      const files = [await storedFile(channelId), await storedFile(channelId)];
      const reader = await stand.connect(app(), 'reader', { as: readerId });
      const messages = recordEvents(reader, MESSAGE_NEW_EVENT, MessageNewEvent.parse);
      const mentions = recordEvents(reader, MENTION_NEW_EVENT);
      const post = await repeatable(channelId, {
        clientMsgId: randomUUIDv7(),
        body: `<@${readerId}> the report`,
        attachmentIds: files.map((file) => file.id),
      });

      // The first copy stops with the channel row locked; the repeat has missed the stored message
      // by then and queues for that row, so it reads the files only after the first has committed.
      const { write: first, other: repeat } = await raceUnderChannelLock(
        stand.prisma,
        DEFAULT_AUTHOR_ID,
        post,
        post,
      );

      expect({ first: first.status, repeat: repeat.status }).toEqual({ first: 201, repeat: 201 });
      const message = MessageResponse.parse(await first.json());
      expect(message.attachments).toHaveLength(2);
      expect(await repeat.json()).toEqual(message);
      expect(await stand.prisma.message.count({ where: { channelId } })).toBe(1);
      expect(await lastSeq(channelId)).toBe(1n);
      expect(await stand.prisma.attachment.count()).toBe(2);
      expect(await stand.prisma.mention.count()).toBe(1);
      expect(await stand.prisma.outbox.count({ where: { type: 'mention.created' } })).toBe(1);

      // The next message is the control: once its events are here, a second one of the repeat
      // would have come before them.
      const next = await send(channelId, { body: `<@${readerId}> next` });
      const { id: nextId } = MessageResponse.parse(await next.json());
      await messages.waitForCount(2);
      await mentions.waitForCount(2);
      expect(messages.events.map((event) => event.message.id)).toEqual([message.id, nextId]);
      expect(mentions.events).toEqual([
        expect.objectContaining({ messageId: message.id }),
        expect.objectContaining({ messageId: nextId }),
      ]);
    },
    caseTimeout(3),
  );

  it(
    'stores the repeat when the first rolls back: the files are free again',
    async () => {
      const channelId = await createChannel(stand.prisma);
      const file = await storedFile(channelId);
      const clientMsgId = randomUUIDv7();
      const post = await repeatable(channelId, {
        clientMsgId,
        body: 'the report',
        attachmentIds: [file.id],
      });

      const rolledBack = new Error('the first send fails');
      let repeating: Promise<Response> | undefined;
      let firstId: string | undefined;
      try {
        // The first copy, by hand: it has written everything and fails before its commit.
        await expect(
          stand.prisma.$transaction(
            async (tx) => {
              const [backend] = await tx.$queryRaw<{ pid: number }[]>`
                SELECT pg_backend_pid() AS pid`;
              const { lastSeq: seq } = await tx.channel.update({
                where: { id: channelId },
                data: { lastSeq: { increment: 1 } },
              });
              const first = await tx.message.create({
                data: {
                  channelId,
                  authorId: DEFAULT_AUTHOR_ID,
                  clientMsgId,
                  seq,
                  body: 'the report',
                  bodyText: 'the report',
                },
              });
              firstId = first.id;
              await tx.attachment.create({ data: { fileId: file.id, messageId: first.id } });

              repeating = post();
              await waitFor(async () => {
                if ((await waitingOn(stand.prisma, backend!.pid)) === null) {
                  throw new Error('The repeat does not wait for the first send yet');
                }
              });
              throw rolledBack;
            },
            { timeout: LOCK_HOLD_TIMEOUT_MS },
          ),
        ).rejects.toBe(rolledBack);

        const repeat = await repeating!;
        expect(repeat.status).toBe(201);
        const message = MessageResponse.parse(await repeat.json());
        expect(message).toMatchObject({ clientMsgId, seq: '1', body: 'the report' });
        expect(message.id).not.toBe(firstId);
        expect(message.attachments?.map((attachment) => attachment.fileId)).toEqual([file.id]);
        expect(await stand.prisma.message.count({ where: { channelId } })).toBe(1);
        expect(await stand.prisma.attachment.count()).toBe(1);
      } finally {
        await repeating?.catch(() => {});
      }
    },
    caseTimeout(1),
  );

  it('still refuses the file to another author who sends the same key', async () => {
    const { channelId, readerId } = await conversation('PUBLIC');
    const file = await storedFile(channelId);
    const payload = {
      clientMsgId: randomUUIDv7(),
      body: 'only the author gets this back',
      attachmentIds: [file.id],
    };
    expect((await (await repeatable(channelId, payload))()).status).toBe(201);

    const foreign = await (await repeatable(channelId, payload, readerId))();

    expect(foreign.status).toBe(400);
    const answer = await foreign.text();
    expect(JSON.parse(answer)).toMatchObject({ code: 'message.attachment_invalid' });
    expect(answer).not.toContain(payload.body);
    expect(await stand.prisma.message.count({ where: { channelId } })).toBe(1);
  });
});

describe('attachments table', () => {
  it('refuses an attachment with no owner (attachments_one_owner)', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId);
    await expect(
      stand.prisma.$executeRaw`INSERT INTO attachments (file_id) VALUES (${file.id}::uuid)`,
    ).rejects.toThrow(/attachments_one_owner/);
  });
});
