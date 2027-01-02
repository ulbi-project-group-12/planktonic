// Negative access tests of message search and files (UL-423, docs/access-audit.md): the rows that
// the specs of those features leave open. The pattern is OWASP WSTG-ATHZ-02 / ATHZ-04: a person
// with the same rights elsewhere asks for a resource by its text, id or link. Three kinds of
// people: never a member, removed through the real route, and a deactivated account.
//
// Every refusal has its control in the same test: a member, or the same person with the same
// session before the removal, does find the message or get the file. Already covered elsewhere and
// not repeated: search-access.int-spec.ts (strangers in search), message-attachments.int-spec.ts,
// task-files.int-spec.ts, impersonation.int-spec.ts, e2e/tests/file-access.spec.ts (expired link).
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import {
  FileDownloadResponse,
  type SearchMessagesResponse,
  SearchMessagesResponseSchema,
  SignFilesResponse,
  UploadUrlResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../../src/core/config/env.js';
import { BASE_BOARD_COLUMNS } from '../../../src/core/prisma/base-board-columns.js';
import { s3SettingsFrom, StorageService } from '../../../src/core/storage/storage.service.js';
import { previewKeyOf } from '../../../src/modules/files/image-previews.js';
import { DEFAULT_AUTHOR_ID } from '../../../src/modules/messages/default-author.js';
import { authorization, postReply } from '../support/http.js';
import { type SearchFixture, type SearchParams, searchHelpers } from '../support/search.js';
import { impersonate } from '../support/impersonate.js';
import { useStand } from '../support/stand.js';
import { ensureBucket } from '../support/storage.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const { fixture, member, privateChannel, conversation, send, searchRaw } = searchHelpers(stand);

/** One request with a ready `Authorization` header, so a person keeps one session for a test. */
async function api(
  header: string,
  path: string,
  { method, body }: { method?: string; body?: unknown } = {},
): Promise<{ status: number; text: string; code: unknown }> {
  const response = await fetch(`${await stand.apps[0]!.getUrl()}/api${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      authorization: header,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const code = text === '' ? undefined : (JSON.parse(text) as { code?: unknown }).code;
  return { status: response.status, text, code };
}

const signIn = (userId?: string): Promise<string> => authorization(stand.apps[0]!, userId);

function expectNoneOf(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) expect(text).not.toContain(secret);
}

async function deactivate(userId: string): Promise<void> {
  await stand.prisma.user.update({ where: { id: userId }, data: { deactivatedAt: new Date() } });
}

/**
 * A workspace owned by the seeded author. `insider` reads all of it: the public and the private
 * channel of its project, a DM with the author and a group with `peer`.
 */
async function createWorld() {
  const f = await fixture();
  await stand.prisma.workspaceMember.update({
    where: { workspaceId_userId: { workspaceId: f.workspaceId, userId: DEFAULT_AUTHOR_ID } },
    data: { role: 'OWNER' },
  });
  const insider = await member(f);
  const peer = await member(f);
  return {
    ...f,
    insider,
    peer,
    privateId: await privateChannel(f, [insider, peer]),
    dmId: await conversation(f, 'DM', [insider]),
    groupId: await conversation(f, 'GROUP', [insider, peer]),
  };
}

type World = Awaited<ReturnType<typeof createWorld>>;
type RemovedFrom = 'channel' | 'project' | 'workspace';

/** The owner removes the insider through the route the screen uses. */
async function remove(w: World, from: RemovedFrom): Promise<void> {
  const path = {
    channel: `/channels/${w.privateId}/members/${w.insider}`,
    project: `/projects/IT/members/${w.insider}`,
    workspace: `/members/${w.insider}`,
  }[from];
  const removed = await api(await signIn(), `/workspaces/${w.slug}${path}`, { method: 'DELETE' });
  expect(removed.status, removed.text).toBe(204);
}

/** A word no other message has; mixed letters and digits, so full text keeps it as one token. */
const uniqueWord = (): string => `zq7${randomUUID().replaceAll('-', '').slice(0, 12)}`;

/** As in search-access.int-spec.ts: without its last letter only similarity finds the word. */
const MODES = [
  { mode: 'full-text search', query: (word: string) => word, approximate: false, cursor: '' },
  {
    mode: 'the similarity fallback',
    query: (word: string) => word.slice(0, -1),
    approximate: true,
    cursor: 't:',
  },
] as const;

/** Full text finding nothing falls back to similarity, so an empty answer is `approximate`. */
const NOTHING_FOUND = { items: [], nextCursor: null, approximate: true };

describe('search', () => {
  /** A search that must succeed: the ids it found, the page and the raw body for leak checks. */
  async function found(slug: string, query: SearchParams, header: string) {
    const response = await searchRaw(slug, query, undefined, header);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const page: SearchMessagesResponse = SearchMessagesResponseSchema.parse(JSON.parse(text));
    return { ids: page.items.map((hit) => hit.id), page, text };
  }

  async function channelName(id: string): Promise<string> {
    return (await stand.prisma.channel.findUniqueOrThrow({ where: { id } })).name!;
  }

  describe.each(MODES)('through $mode', ({ query, approximate, cursor: prefix }) => {
    it.each([
      { from: 'channel', left: ['open', 'dm'] },
      { from: 'project', left: ['dm'] },
    ] as const)('a member removed from the $from finds only $left', async ({ from, left }) => {
      const w = await createWorld();
      const word = uniqueWord();
      const sent = {
        open: await send(w.publicChannelId, `release checklist ${word} open`),
        closed: await send(w.privateId, `release checklist ${word} closedplans`),
        dm: await send(w.dmId, `release checklist ${word} direct`),
      };
      const header = await signIn(w.insider);
      const before = await found(w.slug, { q: query(word) }, header);
      expect(before.page.approximate).toBe(approximate);
      expect(before.ids.sort()).toEqual([sent.open.id, sent.closed.id, sent.dm.id].sort());

      await remove(w, from);

      const after = await found(w.slug, { q: query(word) }, header);
      expect(after.ids.sort()).toEqual(left.map((place) => sent[place].id).sort());
      expectNoneOf(after.text, [
        'closedplans',
        sent.closed.id,
        w.privateId,
        await channelName(w.privateId),
      ]);
    });

    it('a cursor, kept from before the removal or forged, opens no closed channel', async () => {
      const w = await createWorld();
      const word = uniqueWord();
      const q = query(word);
      const open = await send(w.publicChannelId, `release checklist ${word} attached`);
      const older = await send(w.privateId, `release checklist ${word} attached`);
      const newer = await send(w.privateId, `release checklist ${word} attached`);
      const header = await signIn(w.insider);
      const uninvited = await signIn(await member(w));

      // Equal ranks: newest first, so the second page starts inside the private channel.
      const first = await found(w.slug, { q, limit: '1' }, header);
      expect(first.ids).toEqual([newer.id]);
      const kept = first.page.nextCursor!;
      expect((await found(w.slug, { q, cursor: kept }, header)).ids).toEqual([older.id, open.id]);
      // Ranked above every message, so the page after it holds all the reader may see.
      const forged = `${prefix}1000~ffffffff-ffff-ffff-ffff-ffffffffffff`;
      expect((await found(w.slug, { q, cursor: forged }, header)).ids).toEqual([
        newer.id,
        older.id,
        open.id,
      ]);

      await remove(w, 'channel');

      for (const reader of [header, uninvited]) {
        for (const cursor of [kept, forged]) {
          const page = await found(w.slug, { q, cursor }, reader);
          expect(page.ids).toEqual([open.id]);
          expectNoneOf(page.text, [older.id, newer.id, w.privateId]);
        }
      }
    });

    it('a filter by a foreign project or by an author of a closed channel finds nothing', async () => {
      const w = await createWorld();
      const word = uniqueWord();
      const q = query(word);
      const message = await send(w.privateId, `release checklist ${word} attached`);
      const byProject = { q, projectId: w.projectId };
      const byAuthor = { q, authorId: DEFAULT_AUTHOR_ID };
      const reader = await signIn(w.insider);
      expect((await found(w.slug, byProject, reader)).ids).toEqual([message.id]);
      expect((await found(w.slug, byAuthor, reader)).ids).toEqual([message.id]);

      // Not an error that would confirm the project: the same answer as for an unknown id.
      const outside = await signIn(await member(w, { project: false }));
      expect((await found(w.slug, byProject, outside)).page).toEqual(NOTHING_FOUND);
      const unknown = await found(w.slug, { q, projectId: randomUUIDv7() }, outside);
      expect(unknown.page).toEqual(NOTHING_FOUND);

      const uninvited = await signIn(await member(w));
      expect((await found(w.slug, byAuthor, uninvited)).page).toEqual(NOTHING_FOUND);
    });
  });

  // Both are refused before the query runs, so one search mode is enough.
  it('a member removed from the workspace gets the answer of a missing workspace', async () => {
    const w = await createWorld();
    const q = uniqueWord();
    const message = await send(w.dmId, `release checklist ${q} attached`);
    const header = await signIn(w.insider);
    expect((await found(w.slug, { q }, header)).ids).toEqual([message.id]);

    await remove(w, 'workspace');

    const response = await searchRaw(w.slug, { q }, undefined, header);
    expect(response.status).toBe(404);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ code: 'workspace.not_found' });
    const missing = await searchRaw(`it-${randomUUID()}`, { q }, undefined, header);
    expect(body).toEqual(await missing.json());
  });

  it('a deactivated account is refused with the token it already had', async () => {
    const w = await createWorld();
    const q = uniqueWord();
    const message = await send(w.publicChannelId, `release checklist ${q} attached`);
    const header = await signIn(w.insider);
    expect((await found(w.slug, { q }, header)).ids).toEqual([message.id]);

    await deactivate(w.insider);

    const response = await searchRaw(w.slug, { q }, undefined, header);
    expect(response.status).toBe(401);
    expectNoneOf(await response.text(), [q, message.id]);
  });
});

describe('files', () => {
  interface StoredFile {
    id: string;
    name: string;
    storageKey: string;
  }

  /** The row of a READY image with its previews made; the bytes only where a test stores them. */
  async function storedFile(
    owner: { workspaceId: string } & ({ channelId: string } | { taskId: string }),
    uploaderId = DEFAULT_AUTHOR_ID,
  ): Promise<StoredFile> {
    const id = randomUUIDv7();
    const place = 'channelId' in owner ? `ch/${owner.channelId}` : `task/${owner.taskId}`;
    return stand.prisma.file.create({
      data: {
        ...owner,
        id,
        uploaderId,
        storageKey: `ws/${owner.workspaceId}/${place}/${id}/${randomUUID()}`,
        name: `plan-${randomUUID()}.png`,
        size: 5,
        mime: 'image/png',
        status: 'READY',
        completedAt: new Date(),
        width: 10,
        height: 10,
      },
      select: { id: true, name: true, storageKey: true },
    });
  }

  /** A file sent to the channel: rows as a send leaves them, without its rate limit. */
  async function sentFile(channelId: string, uploaderId?: string): Promise<StoredFile> {
    const channel = await stand.prisma.channel.update({
      where: { id: channelId },
      data: { lastSeq: { increment: 1 } },
    });
    const file = await storedFile({ workspaceId: channel.workspaceId, channelId }, uploaderId);
    await stand.prisma.message.create({
      data: {
        channelId,
        authorId: uploaderId ?? DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUIDv7(),
        seq: channel.lastSeq,
        body: '',
        bodyText: '',
        attachments: { create: { fileId: file.id } },
      },
    });
    return file;
  }

  /** Task IT-1 of the world's project. */
  async function createTask(w: SearchFixture): Promise<string> {
    const project = await stand.prisma.project.update({
      where: { id: w.projectId },
      data: { taskSeq: 1, boardColumns: { create: [...BASE_BOARD_COLUMNS] } },
      include: { boardColumns: true },
    });
    const task = await stand.prisma.task.create({
      data: {
        projectId: w.projectId,
        number: 1,
        title: 'Files task',
        authorId: DEFAULT_AUTHOR_ID,
        columnId: project.boardColumns.find((column) => column.category === 'TODO')!.id,
        position: 'a0',
      },
    });
    return task.id;
  }

  async function join(f: SearchFixture, userId: string): Promise<void> {
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: f.workspaceId, userId, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: f.projectId, userId, role: 'MEMBER' },
    });
  }

  /** One file per place of the world, and one in another workspace that the insider is in too. */
  async function worldWithFiles() {
    const w = await createWorld();
    const elsewhere = await fixture();
    await join(elsewhere, w.insider);
    const taskId = await createTask(w);
    const task = await storedFile({ workspaceId: w.workspaceId, taskId });
    await stand.prisma.attachment.create({ data: { fileId: task.id, taskId } });
    const files = {
      open: await sentFile(w.publicChannelId),
      closed: await sentFile(w.privateId),
      // The insider's own upload: having sent a file is no right to it after a removal.
      own: await sentFile(w.privateId, w.insider),
      dm: await sentFile(w.dmId),
      group: await sentFile(w.groupId),
      task,
      elsewhere: await sentFile(elsewhere.publicChannelId),
    };
    return { w, elsewhere, files };
  }

  type Files = Awaited<ReturnType<typeof worldWithFiles>>['files'];
  type Place = keyof Files;
  const EVERYWHERE: readonly Place[] = [
    'open',
    'closed',
    'own',
    'dm',
    'group',
    'task',
    'elsewhere',
  ];

  /** Both doors to a link, download and the batch, open exactly the files of `readable`. */
  async function expectReach(header: string, files: Files, readable: readonly Place[]) {
    for (const place of EVERYWHERE) {
      const { id, name, storageKey } = files[place];
      const answer = await api(header, `/files/${id}/download`);
      if (readable.includes(place)) {
        expect(answer.status, place).toBe(200);
        expect(FileDownloadResponse.parse(JSON.parse(answer.text)).url).toContain(storageKey);
      } else {
        expect(answer.status, place).toBe(403);
        expect(answer.code).toBe('file.download_forbidden');
        expectNoneOf(answer.text, [name, storageKey, 'X-Amz']);
      }
    }

    const ids = EVERYWHERE.map((place) => files[place].id);
    const batch = await api(header, '/files/sign', { body: { ids } });
    expect(batch.status, batch.text).toBe(200);
    // The raw body: parsing by the contract would drop a link leaked next to `unavailable`.
    expect((JSON.parse(batch.text) as { files: unknown }).files).toEqual(
      EVERYWHERE.map((place) =>
        readable.includes(place)
          ? {
              id: files[place].id,
              status: 'signed',
              url: expect.stringContaining(files[place].storageKey) as string,
              thumbUrl: expect.stringContaining(`${files[place].id}/thumb_320.webp`) as string,
              previewUrl: expect.stringContaining(`${files[place].id}/preview_1280.webp`) as string,
            }
          : { id: files[place].id, status: 'unavailable' },
      ),
    );
  }

  it.each<{ who: string; project: boolean; reads: readonly Place[] }>([
    { who: 'a project member', project: true, reads: ['open', 'task', 'elsewhere'] },
    { who: 'a workspace member outside the project', project: false, reads: ['elsewhere'] },
  ])('$who gets no link to a file of a closed place', async ({ project, reads }) => {
    const { w, elsewhere, files } = await worldWithFiles();
    await expectReach(await signIn(w.insider), files, EVERYWHERE);

    const outsider = await member(w, { project });
    await join(elsewhere, outsider);
    await expectReach(await signIn(outsider), files, reads);
  });

  it('the owner of another workspace gets a link only to its own files', async () => {
    const { w, elsewhere, files } = await worldWithFiles();
    await expectReach(await signIn(w.insider), files, EVERYWHERE);

    const owner = await member(elsewhere);
    await stand.prisma.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId: elsewhere.workspaceId, userId: owner } },
      data: { role: 'OWNER' },
    });
    await expectReach(await signIn(owner), files, ['elsewhere']);
  });

  it.each<{ from: RemovedFrom; reads: readonly Place[] }>([
    { from: 'channel', reads: ['open', 'dm', 'group', 'task', 'elsewhere'] },
    { from: 'project', reads: ['dm', 'group', 'elsewhere'] },
    // The DM and group rows outlive a workspace removal: only the membership check refuses.
    { from: 'workspace', reads: ['elsewhere'] },
  ])('a member removed from the $from gets no new link', async ({ from, reads }) => {
    const { w, files } = await worldWithFiles();
    const header = await signIn(w.insider);
    await expectReach(header, files, EVERYWHERE);

    await remove(w, from);

    await expectReach(header, files, reads);
    // The file is still there for those who stayed.
    const stayed = await api(await signIn(w.peer), `/files/${files.closed.id}/download`);
    expect(stayed.status).toBe(200);
  });

  it('a deactivated account gets no link with the token it already had', async () => {
    const w = await createWorld();
    const file = await sentFile(w.publicChannelId);
    const header = await signIn(w.insider);
    const requests = [
      { path: `/files/${file.id}/download`, call: {}, before: 200 },
      { path: '/files/sign', call: { body: { ids: [file.id] } }, before: 200 },
      {
        path: '/files/upload-url',
        call: {
          body: { channelId: w.publicChannelId, name: 'a.txt', size: 5, mime: 'text/plain' },
        },
        before: 201,
      },
    ];
    for (const { path, call, before } of requests) {
      expect((await api(header, path, call)).status, path).toBe(before);
    }

    await deactivate(w.insider);

    for (const { path, call } of requests) {
      const refused = await api(header, path, call);
      expect(refused.status, path).toBe(401);
      expectNoneOf(refused.text, [file.storageKey, 'X-Amz']);
    }
  });

  // The batch is a POST, yet it only reads: the one exception to the read-only rule of a support
  // session (UL-894, ADR-0007 §7.3). It opens the images of PUBLIC channels and nothing else.
  describe('the batch in an impersonation session', () => {
    const signIds = async (header: string, ids: readonly string[]) => {
      const answer = await api(header, '/files/sign', { body: { ids } });
      expect(answer.status, answer.text).toBe(200);
      return answer;
    };

    it('signs the images of PUBLIC channels only', async () => {
      const { w, files } = await worldWithFiles();
      const archived = await fixture();
      await join(archived, w.insider);
      const foreign = await fixture();
      const more = {
        archived: await sentFile(archived.publicChannelId),
        foreign: await sentFile(foreign.publicChannelId),
        document: await sentFile(w.publicChannelId),
        deleted: await sentFile(w.publicChannelId),
        // The insider's own upload to the PUBLIC channel, READY but not sent yet.
        draft: await storedFile(
          { workspaceId: w.workspaceId, channelId: w.publicChannelId },
          w.insider,
        ),
      };
      await stand.prisma.channel.update({
        where: { id: archived.publicChannelId },
        data: { archivedAt: new Date() },
      });
      await stand.prisma.file.update({
        where: { id: more.document.id },
        data: { mime: 'application/pdf' },
      });
      await stand.prisma.message.updateMany({
        where: { attachments: { some: { fileId: more.deleted.id } } },
        data: { deletedAt: new Date() },
      });
      const all = { ...files, ...more };
      type Any = keyof typeof all;
      const places = Object.keys(all) as Any[];
      const ids = [...places.map((place) => all[place].id), randomUUIDv7()];
      // The raw body, each refused item whole: a link left next to `unavailable` must fail here,
      // a preview's too, whose address holds neither the file's name nor its storage key.
      const raw = (text: string) => (JSON.parse(text) as { files: unknown }).files;
      const only = (signed: readonly Any[]) =>
        ids.map((id) =>
          signed.some((place) => all[place].id === id)
            ? (expect.objectContaining({ id, status: 'signed' }) as unknown)
            : { id, status: 'unavailable' },
        );

      const support = await signIds(await impersonate(stand, w.insider), ids);
      const shown: Any[] = ['open', 'elsewhere', 'archived'];
      expect(raw(support.text)).toEqual(only(shown));
      expectNoneOf(
        support.text,
        places
          .filter((place) => !shown.includes(place))
          .flatMap((place) => [all[place].name, all[place].storageKey]),
      );

      // The user themself gets the rest too: the refusals come from the session, not the data.
      const own = await signIds(await signIn(w.insider), ids);
      expect(raw(own.text)).toEqual(only([...EVERYWHERE, 'archived', 'document']));
    });

    it.each(['the session itself', "the admin's Admin Mode", "the admin's own session"] as const)(
      'gives no link that outlives %s',
      async (first) => {
        const w = await createWorld();
        const file = await sentFile(w.publicChannelId);
        const header = await impersonate(stand, w.insider);
        const session = await stand.prisma.session.findFirstOrThrow({
          where: { userId: w.insider, impersonatorId: { not: null } },
        });
        const end = new Date(Date.now() + 60_000);
        await stand.prisma.session.update(
          first === 'the session itself'
            ? { where: { id: session.id }, data: { expiresAt: end } }
            : {
                where: { id: session.parentSessionId! },
                data:
                  first === "the admin's Admin Mode" ? { adminModeUntil: end } : { expiresAt: end },
              },
        );

        const batch = await signIds(header, [file.id]);
        const answer = SignFilesResponse.parse(JSON.parse(batch.text));
        const [signed] = answer.files;
        if (signed?.status !== 'signed') throw new Error('the file was not signed');
        const download = await api(header, `/files/${file.id}/download`);
        expect(download.status, download.text).toBe(200);
        const { url, expiresAt } = FileDownloadResponse.parse(JSON.parse(download.text));
        for (const [link, told] of [
          [signed.url, answer.expiresAt],
          [signed.thumbUrl!, answer.expiresAt],
          [signed.previewUrl!, answer.expiresAt],
          [url, expiresAt],
        ] as const) {
          const query = new URL(link).searchParams;
          // 20261229T101500Z → 2026-12-29T10:15:00Z
          const signedAt = Date.parse(
            query
              .get('X-Amz-Date')!
              .replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'),
          );
          const seconds = Number(query.get('X-Amz-Expires'));
          expect(seconds).toBeGreaterThan(0);
          expect(signedAt + seconds * 1000).toBeLessThanOrEqual(end.getTime());
          // The answer promises no more than the link gives.
          expect(Date.parse(told)).toBeLessThanOrEqual(signedAt + seconds * 1000);
        }
      },
    );

    it('journals the request once, without the files, and refuses the other file writes', async () => {
      const w = await createWorld();
      const file = await sentFile(w.publicChannelId);
      const header = await impersonate(stand, w.insider);
      await signIds(header, [file.id]);

      const rows = await stand.prisma.auditLog.findMany({
        where: { subjectUserId: w.insider, action: 'impersonation.request' },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.meta).toMatchObject({
        method: 'POST',
        route: '/api/files/sign',
        resourceIds: {},
      });
      expectNoneOf(JSON.stringify(rows), [file.id, file.name, file.storageKey]);

      const upload = { channelId: w.publicChannelId, name: 'a.txt', size: 5, mime: 'text/plain' };
      for (const [path, body] of [
        ['/files/upload-url', upload],
        [`/files/${file.id}/complete`, {}],
      ] as const) {
        const refused = await api(header, path, { body });
        expect(refused, path).toMatchObject({ status: 403, code: 'impersonation.read_only' });
      }
    });

    it('gives no new link once the session is stopped', async () => {
      const w = await createWorld();
      const file = await sentFile(w.publicChannelId);
      const header = await impersonate(stand, w.insider);
      expect((await signIds(header, [file.id])).text).toContain('X-Amz');

      const stopped = await api(header, '/auth/impersonation/stop', { method: 'POST' });
      expect(stopped.status, stopped.text).toBe(200);

      const refused = await api(header, '/files/sign', { body: { ids: [file.id] } });
      expect(refused.status).toBe(401);
      expectNoneOf(refused.text, [file.storageKey, 'X-Amz']);
    });
  });

  async function bucketReady(): Promise<StorageService> {
    const app = stand.apps[0]!;
    await ensureBucket(s3SettingsFrom(app.get(ConfigService<Env, true>)));
    return app.get(StorageService);
  }

  it('the store serves neither a file nor its previews without a link signed for them', async () => {
    const storage = await bucketReady();
    const w = await createWorld();
    const closed = await sentFile(w.privateId);
    const open = await sentFile(w.publicChannelId);
    const objects = [
      closed.storageKey,
      previewKeyOf(closed.storageKey, 'thumb_320'),
      previewKeyOf(closed.storageKey, 'preview_1280'),
      open.storageKey,
    ];
    for (const key of objects) {
      await storage.write(key, new TextEncoder().encode('bytes'), 'image/png');
    }
    const linksOf = async (userId: string, id: string) => {
      const answer = await api(await signIn(userId), '/files/sign', { body: { ids: [id] } });
      const [file] = SignFilesResponse.parse(JSON.parse(answer.text)).files;
      if (file?.status !== 'signed') throw new Error('the file was not signed');
      return [file.url, file.thumbUrl!, file.previewUrl!].map((link) => new URL(link));
    };
    // What an uninvited project member does hold: a working link to a file they may read.
    const [held] = await linksOf(await member(w), open.id);
    expect((await fetch(held!)).status).toBe(200);

    for (const link of await linksOf(w.insider, closed.id)) {
      const served = await fetch(link);
      expect(served.status).toBe(200);
      expect(await served.text()).toBe('bytes');

      const bare = new URL(link.pathname, link.origin);
      const moved = new URL(held!);
      moved.pathname = link.pathname;
      for (const url of [bare, moved]) {
        const refused = await fetch(url);
        expect(refused.status).toBe(403);
        expect(await refused.text()).not.toBe('bytes');
      }
    }
  });

  it.each([
    {
      from: 'channel',
      upload: { status: 404, code: 'channel.not_found' },
      complete: { status: 404, code: 'channel.not_found' },
    },
    {
      from: 'project',
      upload: { status: 404, code: 'task.not_found' },
      complete: { status: 403, code: 'file.upload_forbidden' },
    },
  ] as const)(
    'a member removed from the $from can neither start nor finish an upload there',
    async ({ from, upload, complete }) => {
      await bucketReady();
      const w = await createWorld();
      const target =
        from === 'channel' ? { channelId: w.privateId } : { taskId: await createTask(w) };
      const body = { ...target, name: 'late.txt', size: 5, mime: 'text/plain' };
      const header = await signIn(w.insider);
      const started = await api(header, '/files/upload-url', { body });
      expect(started.status, started.text).toBe(201);
      const { file } = UploadUrlResponse.parse(JSON.parse(started.text));
      const finish = () => api(header, `/files/${file.id}/complete`, { method: 'POST' });
      // Past the access check: only the bytes are missing.
      expect(await finish()).toMatchObject({ status: 409, code: 'file.not_uploaded' });

      // Someone never invited gets the same refusal as the removed member below.
      const uninvited = await signIn(await member(w, { project: from === 'channel' }));
      expect(await api(uninvited, '/files/upload-url', { body })).toMatchObject(upload);

      await remove(w, from);

      expect(await api(header, '/files/upload-url', { body })).toMatchObject(upload);
      expect(await finish()).toMatchObject(complete);
      const rows = await stand.prisma.file.findMany({ where: target });
      expect(rows.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: file.id, status: 'PENDING' },
      ]);
    },
  );

  it('attaching a foreign file by its id to a readable place does not open it', async () => {
    const w = await createWorld();
    await createTask(w);
    const { workspaceId } = w;
    const sent = await sentFile(w.privateId);
    const draft = await storedFile({ workspaceId, channelId: w.privateId });
    const thiefId = await member(w);
    const thief = await signIn(thiefId);
    const own = await storedFile({ workspaceId, channelId: w.publicChannelId }, thiefId);
    const attach = (header: string, channelId: string, fileId: string) =>
      api(header, `/channels/${channelId}/messages`, {
        body: { clientMsgId: randomUUIDv7(), body: 'mine now', attachmentIds: [fileId] },
      });

    for (const file of [sent, draft]) {
      const toChannel = await attach(thief, w.publicChannelId, file.id);
      expect(toChannel).toMatchObject({ status: 400, code: 'message.attachment_invalid' });
      const toTask = await api(thief, `/workspaces/${w.slug}/projects/IT/tasks/IT-1/files`, {
        body: { fileId: file.id },
      });
      expect(toTask).toMatchObject({ status: 400, code: 'task.attachment_invalid' });
      expectNoneOf(toChannel.text + toTask.text, [file.name, file.storageKey]);
    }
    expect(await stand.prisma.message.count({ where: { channelId: w.publicChannelId } })).toBe(0);
    expect((await api(thief, `/files/${sent.id}/download`)).status).toBe(403);
    // Not attached to anything: missing for everyone, its uploader included.
    expect((await api(thief, `/files/${draft.id}/download`)).status).toBe(404);

    // The same send works with a file of one's own, and the draft is still its uploader's to send.
    expect((await attach(thief, w.publicChannelId, own.id)).status).toBe(201);
    expect((await attach(await signIn(), w.privateId, draft.id)).status).toBe(201);
    const reader = await signIn(w.insider);
    expect((await api(reader, `/files/${draft.id}/download`)).status).toBe(200);
    expect((await api(thief, `/files/${draft.id}/download`)).status).toBe(403);
  });

  it("attaching another member's upload is refused in the very place it was made for", async () => {
    const w = await createWorld();
    const { workspaceId } = w;
    const taskId = await createTask(w);
    // The place is right and open to both people: the uploader is the only reason to refuse.
    const doors = [
      {
        file: await storedFile({ workspaceId, channelId: w.publicChannelId }),
        code: 'message.attachment_invalid',
        path: `/channels/${w.publicChannelId}/messages`,
        body: (id: string) => ({ clientMsgId: randomUUIDv7(), body: 'mine', attachmentIds: [id] }),
      },
      {
        file: await storedFile({ workspaceId, taskId }),
        code: 'task.attachment_invalid',
        path: `/workspaces/${w.slug}/projects/IT/tasks/IT-1/files`,
        body: (id: string) => ({ fileId: id }),
      },
    ];
    const other = await signIn(w.insider);
    const uploader = await signIn();
    for (const { file, code, path, body } of doors) {
      const refused = await api(other, path, { body: body(file.id) });
      expect(refused).toMatchObject({ status: 400, code });
      expectNoneOf(refused.text, [file.name, file.storageKey]);
      expect(await stand.prisma.attachment.count({ where: { fileId: file.id } })).toBe(0);

      expect((await api(uploader, path, { body: body(file.id) })).status).toBe(201);
    }
  });
});

describe('search in thread replies (UL-916)', () => {
  it('finds no reply for a member outside its channel or someone outside the workspace', async () => {
    const w = await createWorld();
    const q = uniqueWord();
    const root = await send(w.privateId, 'question');
    const sent = await postReply(stand.apps[0]!, w.privateId, root.id, `checklist ${q} attached`);
    expect(sent.status).toBe(201);
    const { id } = (await sent.json()) as { id: string };
    const query = { q, replies: 'true' };

    const own = await searchRaw(w.slug, query, undefined, await signIn(w.insider));
    const page = SearchMessagesResponseSchema.parse(await own.json());
    expect(page.items.map((hit) => hit.id)).toEqual([id]);

    const uninvited = await searchRaw(w.slug, query, undefined, await signIn(await member(w)));
    expect(uninvited.status).toBe(200);
    expect(await uninvited.json()).toEqual(NOTHING_FOUND);

    const stranger = await member(await fixture());
    const foreign = await searchRaw(w.slug, query, undefined, await signIn(stranger));
    expect(foreign.status).toBe(404);
  });
});
