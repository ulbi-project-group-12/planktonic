// The "Mentions" group of "My work" (UL-311): the read rights inside the list query. A mention row
// outlives its reader's access to the channel, so every case where access is gone first proves
// that the same request DID list the mention, and then that it does not any more.
// Run with `pnpm --filter @app/api test:integration`.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  HERE_MENTION,
  type ListMyMentionsResponse,
  ListMyMentionsResponseSchema,
  mentionToken,
  ThreadReplyResponse,
} from '@app/contracts';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization, deleteMessage, patchMessage, postReply } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { searchHelpers } from './support/search.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const { fixture, member, privateChannel, conversation, send } = searchHelpers(stand);

async function request(
  slug: string,
  userId: string,
  query: Readonly<Record<string, string>> = {},
  header?: string,
): Promise<Response> {
  const app = stand.apps[0]!;
  const search = new URLSearchParams(query).toString();
  return fetch(`${await app.getUrl()}/api/workspaces/${slug}/my-mentions?${search}`, {
    headers: { authorization: header ?? (await authorization(app, userId)) },
  });
}

async function list(
  slug: string,
  userId: string,
  query: Readonly<Record<string, string>> = {},
): Promise<ListMyMentionsResponse> {
  const response = await request(slug, userId, query);
  expect(response.status).toBe(200);
  return ListMyMentionsResponseSchema.parse(await response.json());
}

const messageIds = (page: ListMyMentionsResponse) => page.items.map(({ message }) => message.id);

describe('GET /workspaces/:slug/my-mentions (UL-311)', () => {
  it('hides a mention in a private channel the caller was removed from', async () => {
    const f = await fixture();
    const reader = await member(f);
    const channelId = await privateChannel(f, [reader]);
    const message = await send(channelId, `secret plan ${mentionToken(reader)}`);
    expect(messageIds(await list(f.slug, reader))).toEqual([message.id]);

    await stand.prisma.channelMember.delete({
      where: { channelId_userId: { channelId, userId: reader } },
    });

    // The row itself is still there: only the query keeps it out.
    expect(await stand.prisma.mention.count({ where: { userId: reader } })).toBe(1);
    const response = await request(f.slug, reader);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [], nextCursor: null });
  });

  it('hides a mention in a project the caller left, and lists it again once they are back', async () => {
    const f = await fixture();
    const reader = await member(f);
    const message = await send(f.publicChannelId, `hi ${mentionToken(reader)}`);
    expect(messageIds(await list(f.slug, reader))).toEqual([message.id]);

    await stand.prisma.projectMember.delete({
      where: { projectId_userId: { projectId: f.projectId, userId: reader } },
    });
    expect(await list(f.slug, reader)).toEqual({ items: [], nextCursor: null });

    // The admin role of the workspace does not widen reading (ADR-0002 §4).
    await stand.prisma.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId: f.workspaceId, userId: reader } },
      data: { role: 'ADMIN' },
    });
    expect(await list(f.slug, reader)).toEqual({ items: [], nextCursor: null });

    await stand.prisma.projectMember.create({
      data: { projectId: f.projectId, userId: reader, role: 'MEMBER' },
    });
    expect(messageIds(await list(f.slug, reader))).toEqual([message.id]);
  });

  it('never lets hidden mentions into a page, its size or its cursor', async () => {
    const f = await fixture();
    const reader = await member(f);
    const closed = await privateChannel(f, [reader]);
    const body = `ping ${mentionToken(reader)}`;
    const first = await send(f.publicChannelId, body);
    await send(closed, body);
    await send(closed, body);
    const second = await send(f.publicChannelId, body);
    await send(closed, body);

    // Access goes between two pages: the old cursor does not bring the closed channel back.
    const before = await list(f.slug, reader, { limit: '1' });
    expect(before.items[0]?.channel.id).toBe(closed);
    await stand.prisma.channelMember.delete({
      where: { channelId_userId: { channelId: closed, userId: reader } },
    });
    const next = await list(f.slug, reader, { limit: '1', cursor: before.nextCursor! });
    expect(messageIds(next)).toEqual([second.id]);
    const last = await list(f.slug, reader, { limit: '1', cursor: next.nextCursor! });
    expect(messageIds(last)).toEqual([first.id]);
    // Exactly the readable ones fill the page: nothing hints at the others.
    expect(last.nextCursor).toBeNull();
    const full = await list(f.slug, reader, { limit: '2' });
    expect(messageIds(full)).toEqual([second.id, first.id]);
    expect(full.nextCursor).toBeNull();
  });

  it('answers 404 outside the workspace: never a member, or not any more', async () => {
    const f = await fixture();
    const reader = await member(f);
    const stranger = await member(await fixture());
    await send(f.publicChannelId, `hi ${mentionToken(reader)}`);
    expect((await list(f.slug, reader)).items).toHaveLength(1);

    // Only the workspace membership ends; the project one is left behind.
    await stand.prisma.workspaceMember.delete({
      where: { workspaceId_userId: { workspaceId: f.workspaceId, userId: reader } },
    });

    const missing = await request(`it-${randomUUID()}`, stranger);
    expect(missing.status).toBe(404);
    const answer: unknown = await missing.json();
    expect(answer).toMatchObject({ code: 'workspace.not_found' });
    for (const userId of [reader, stranger]) {
      const response = await request(f.slug, userId);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(answer);
    }
  });

  it('lists only the caller’s own mentions', async () => {
    const f = await fixture();
    const [ann, bob] = [await member(f), await member(f)];
    const forAnn = await send(f.publicChannelId, `hi ${mentionToken(ann)}`);
    const forBob = await send(f.publicChannelId, `hi ${mentionToken(bob)}`);

    expect(messageIds(await list(f.slug, ann))).toEqual([forAnn.id]);
    expect(messageIds(await list(f.slug, bob))).toEqual([forBob.id]);
    expect((await list(f.slug, DEFAULT_AUTHOR_ID)).items).toEqual([]);
  });

  it('keeps the mentions of another workspace out', async () => {
    const [here, elsewhere] = [await fixture(), await fixture()];
    const reader = await member(here);
    await stand.prisma.workspaceMember.create({
      data: { userId: reader, workspaceId: elsewhere.workspaceId, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { userId: reader, projectId: elsewhere.projectId, role: 'MEMBER' },
    });
    const mine = await send(here.publicChannelId, `here ${mentionToken(reader)}`);
    const other = await send(elsewhere.publicChannelId, `there ${mentionToken(reader)}`);

    expect(messageIds(await list(here.slug, reader))).toEqual([mine.id]);
    expect(messageIds(await list(elsewhere.slug, reader))).toEqual([other.id]);
  });

  it('drops a deleted message and never sends its text', async () => {
    const f = await fixture();
    const reader = await member(f);
    const deleted = await send(f.publicChannelId, `oops-text ${mentionToken(reader)}`);
    const marked = await send(f.publicChannelId, `left-text ${mentionToken(reader)}`);
    expect((await list(f.slug, reader)).items).toHaveLength(2);

    expect((await deleteMessage(stand.apps[0]!, f.publicChannelId, deleted.id)).status).toBe(200);
    // The second lock: a tombstone whose mention row and text were somehow left behind.
    await stand.prisma.message.update({
      where: { id: marked.id },
      data: { deletedAt: new Date() },
    });

    const text = await (await request(f.slug, reader)).text();
    expect(JSON.parse(text)).toEqual({ items: [], nextCursor: null });
    expect(text).not.toMatch(/oops-text|left-text/);
  });

  it('drops a message whose edit took the mention out', async () => {
    const f = await fixture();
    const reader = await member(f);
    const message = await send(f.publicChannelId, `hi ${mentionToken(reader)}`);
    expect((await list(f.slug, reader)).items).toHaveLength(1);

    const edited = await patchMessage(
      stand.apps[0]!,
      f.publicChannelId,
      message.id,
      'hi all',
      message.version,
    );
    expect(edited.status).toBe(200);
    expect((await list(f.slug, reader)).items).toEqual([]);
  });

  it('describes a mention with its author, channel and plain text, without the body', async () => {
    const f = await fixture();
    const reader = await member(f);
    const message = await send(
      f.publicChannelId,
      `**Look** ${mentionToken(reader)} at [the docs](https://hidden.example/page)`,
    );
    const channel = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: f.publicChannelId },
    });
    const author = await stand.prisma.user.findUniqueOrThrow({ where: { id: DEFAULT_AUTHOR_ID } });

    const text = await (await request(f.slug, reader)).text();
    const page = JSON.parse(text) as ListMyMentionsResponse;
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      kind: 'USER',
      message: {
        id: message.id,
        channelId: f.publicChannelId,
        seq: message.seq,
        threadRootId: null,
        excerpt: `Look @it-${reader} at the docs`,
        author: { id: DEFAULT_AUTHOR_ID, name: author.name },
      },
      channel: { id: f.publicChannelId, name: channel.name, type: 'PUBLIC' },
    });
    expect(text).not.toContain('hidden.example');
    expect(text).not.toMatch(/"body(Text)?"/);
  });

  it('shows the current names in the excerpt, a deactivated person’s too (UL-846)', async () => {
    const f = await fixture();
    const [reader, colleague] = [await member(f), await member(f)];
    await send(f.publicChannelId, `${mentionToken(reader)} ask ${mentionToken(colleague)}`);
    const excerpt = async () => (await list(f.slug, reader)).items[0]?.message.excerpt;

    await stand.prisma.user.update({ where: { id: reader }, data: { name: 'Rita' } });
    await stand.prisma.user.update({
      where: { id: colleague },
      data: { name: '*Col*', deactivatedAt: new Date() },
    });
    expect(await excerpt()).toBe('@Rita ask @*Col*');

    await stand.prisma.user.update({ where: { id: reader }, data: { name: 'Margarita' } });
    expect(await excerpt()).toBe('@Margarita ask @*Col*');
  });

  it('never names a typed id of a person of another workspace (UL-846)', async () => {
    const [f, elsewhere] = [await fixture(), await fixture()];
    const reader = await member(f);
    const stranger = await member(elsewhere);
    await stand.prisma.user.update({ where: { id: stranger }, data: { name: 'Secret Stranger' } });
    await send(f.publicChannelId, `${mentionToken(reader)} and ${mentionToken(stranger)}`);

    const text = await (await request(f.slug, reader)).text();
    expect(text).not.toContain('Secret Stranger');
    const page = ListMyMentionsResponseSchema.parse(JSON.parse(text));
    expect(page.items[0]?.message.excerpt).toBe(`@it-${reader} and @`);
  });

  it('lists @here as HERE, and a mention in a DM without a channel name', async () => {
    const f = await fixture();
    const reader = await member(f);
    const here = await send(f.publicChannelId, `release ${HERE_MENTION}`);
    const direct = await send(await conversation(f, 'DM', [reader]), `hey ${mentionToken(reader)}`);

    const { items } = await list(f.slug, reader);
    expect(items.map(({ kind, message, channel }) => [message.id, kind, channel.type])).toEqual([
      [direct.id, 'USER', 'DM'],
      [here.id, 'HERE', 'PUBLIC'],
    ]);
    expect(items[0]?.channel.name).toBeNull();
  });

  it('lists a mention in a thread reply with its root and no channel number', async () => {
    const f = await fixture();
    const reader = await member(f);
    const root = await send(f.publicChannelId, 'root');
    const response = await postReply(
      stand.apps[0]!,
      f.publicChannelId,
      root.id,
      `reply ${mentionToken(reader)}`,
    );
    expect(response.status).toBe(201);
    const reply = ThreadReplyResponse.parse(await response.json());

    const { items } = await list(f.slug, reader);
    expect(items).toHaveLength(1);
    expect(items[0]?.message).toMatchObject({ id: reply.id, seq: null, threadRootId: root.id });
  });

  it('pages through mentions of the same millisecond without a loss or a repeat', async () => {
    const f = await fixture();
    const reader = await member(f);
    const sent: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      sent.push((await send(f.publicChannelId, `n${String(i)} ${mentionToken(reader)}`)).id);
    }
    await stand.prisma.mention.updateMany({
      where: { userId: reader },
      data: { createdAt: new Date('2026-12-10T10:00:00.123Z') },
    });

    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    do {
      const page: ListMyMentionsResponse = await list(f.slug, reader, {
        limit: '2',
        ...(cursor === null ? {} : { cursor }),
      });
      seen.push(...messageIds(page));
      sizes.push(page.items.length);
      cursor = page.nextCursor;
    } while (cursor !== null && sizes.length < 5);

    expect(sizes).toEqual([2, 2, 1]);
    expect(seen.toSorted()).toEqual(sent.toSorted());
  });

  it.each([
    ['a malformed cursor', 'cursor', 'yesterday'],
    ['a cursor with an impossible date', 'cursor', `2026-13-45T99:99:99Z_${randomUUID()}`],
    ['a limit above the maximum', 'limit', '51'],
  ])('answers 400 for %s', async (_name, key, value) => {
    const f = await fixture();
    expect((await request(f.slug, DEFAULT_AUTHOR_ID, { [key]: value })).status).toBe(400);
  });

  it('shows an impersonation session only the public channels (ADR-0007 §7.3)', async () => {
    const f = await fixture();
    const reader = await member(f);
    const body = `hi ${mentionToken(reader)}`;
    const shown = await send(f.publicChannelId, body);
    await send(await privateChannel(f, [reader]), body);
    await send(await conversation(f, 'DM', [reader]), body);
    expect((await list(f.slug, reader)).items).toHaveLength(3);

    const response = await request(f.slug, reader, {}, await impersonate(stand, reader));
    expect(response.status).toBe(200);
    const page = ListMyMentionsResponseSchema.parse(await response.json());
    expect(messageIds(page)).toEqual([shown.id]);
  });
});
