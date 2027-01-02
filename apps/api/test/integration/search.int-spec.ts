// Message search against a real, migrated Postgres (UL-363): the generated `search_tsv`, its
// Russian/English stemming, the access predicate inside the SQL, and how edits, soft deletes and
// the body_text backfill change what is found. Run with `pnpm test:integration`.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  mentionToken,
  MessageResponse,
  type SearchMessagesResponse,
  SearchMessagesResponseSchema,
  ThreadReplyResponse,
} from '@app/contracts';
import { backfillBodyText } from '../../prisma/body-text-backfill.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  authorization,
  deleteMessage,
  patchMessage,
  postMessage,
  postReply,
} from './support/http.js';
import { searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});

const { fixture, member, privateChannel, send, searchRaw, search, foundIds } = searchHelpers(stand);

describe('GET /workspaces/:slug/search/messages', () => {
  it('finds messages with author, channel, time, plain text and seq', async () => {
    const f = await fixture();
    const message = await send(f.publicChannelId, 'Release notes are ready');

    const page = await search(f.slug, 'release');

    expect(page).toEqual({
      items: [
        {
          id: message.id,
          seq: '1',
          threadRootId: null,
          channel: {
            id: f.publicChannelId,
            name: expect.any(String) as string,
            type: 'PUBLIC',
            projectKey: 'IT',
          },
          author: { id: DEFAULT_AUTHOR_ID, name: expect.any(String) as string },
          createdAt: message.createdAt,
          editedAt: null,
          text: 'Release notes are ready',
          fragments: [
            { text: 'Release', match: true },
            { text: ' notes are ready', match: false },
          ],
        },
      ],
      nextCursor: null,
      approximate: false,
    });
  });

  it.each([
    ['Russian word forms', 'Обсудили задачи релиза', 'задача'],
    ['Russian word forms, the other way', 'Новая задача', 'задачи'],
    ['English word forms', 'We are deploying the services', 'deployed service'],
    ['a mixed message by its Russian word', 'Починили деплой на staging', 'починить'],
    ['a mixed message by its English word', 'Починили деплой на staging', 'staging'],
    ['a phrase in quotes', 'merge the branch today', '"merge the branch"'],
  ])('finds %s', async (_, body, q) => {
    const f = await fixture();
    const message = await send(f.publicChannelId, body);
    expect(await foundIds(f.slug, q)).toEqual([message.id]);
  });

  it('searches the text without markup: words inside markup match, markup and link addresses do not', async () => {
    const f = await fixture();
    const message = await send(
      f.publicChannelId,
      'Это **жирного** текста, см. [инструкцию](https://secret-host.example/wiki/runbook)',
    );

    expect(await foundIds(f.slug, 'жирный')).toEqual([message.id]);
    expect(await foundIds(f.slug, 'инструкция')).toEqual([message.id]);
    for (const q of ['secret-host.example', 'runbook', 'wiki', 'https']) {
      expect(await foundIds(f.slug, q), q).toEqual([]);
    }
    const [hit] = (await search(f.slug, 'жирный')).items;
    expect(hit?.text).toBe('Это жирного текста, см. инструкцию');
  });

  describe('access', () => {
    it('finds a private channel message only for its members', async () => {
      const f = await fixture();
      const insider = await member(f);
      const outsider = await member(f);
      const outsideProject = await member(f, { project: false });
      const channelId = await privateChannel(f, [insider]);
      const message = await send(channelId, 'секретныйпароль rotation');

      expect(await foundIds(f.slug, 'секретныйпароль')).toEqual([message.id]);
      expect(await foundIds(f.slug, 'секретныйпароль', insider)).toEqual([message.id]);
      expect(await foundIds(f.slug, 'секретныйпароль', outsider)).toEqual([]);
      expect(await foundIds(f.slug, 'секретныйпароль', outsideProject)).toEqual([]);
    });

    it('stops finding a channel for a member removed from it', async () => {
      const f = await fixture();
      const removed = await member(f);
      const channelId = await privateChannel(f, [removed]);
      const message = await send(channelId, 'quarterly budget');
      expect(await foundIds(f.slug, 'budget', removed)).toEqual([message.id]);

      await stand.prisma.channelMember.delete({
        where: { channelId_userId: { channelId, userId: removed } },
      });

      expect(await foundIds(f.slug, 'budget', removed)).toEqual([]);
    });

    it('does not find a public channel for a workspace member outside its project', async () => {
      const f = await fixture();
      const outsideProject = await member(f, { project: false });
      await send(f.publicChannelId, 'roadmap draft');
      expect(await foundIds(f.slug, 'roadmap', outsideProject)).toEqual([]);
    });

    it('answers 404 to someone outside the workspace, the same as for no workspace', async () => {
      const f = await fixture();
      await send(f.publicChannelId, 'roadmap draft');
      const other = await fixture();
      const stranger = await member(other);

      const foreign = await searchRaw(f.slug, { q: 'roadmap' }, stranger);
      const missing = await searchRaw(`it-${randomUUID()}`, { q: 'roadmap' }, stranger);
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(await foreign.json()).toEqual(await missing.json());
    });

    it('does not mix workspaces: a member of two finds only the one searched', async () => {
      const first = await fixture();
      const second = await fixture();
      const a = await send(first.publicChannelId, 'incident review');
      const b = await send(second.publicChannelId, 'incident review');
      expect(await foundIds(first.slug, 'incident')).toEqual([a.id]);
      expect(await foundIds(second.slug, 'incident')).toEqual([b.id]);
    });
  });

  it.each([
    ['full-text', 'квазиморфизм', false],
    ['trigram', 'квазиморфзм', true],
  ])(
    'leaves thread replies out of %s search instead of failing on them (UL-915)',
    async (_, q, approximate) => {
      const f = await fixture();
      const root = await send(f.publicChannelId, 'квазиморфизм');
      // Newer and with more matches, so it would come first and fill a page of one.
      const reply = await postReply(
        stand.apps[0]!,
        f.publicChannelId,
        root.id,
        'квазиморфизм квазиморфизм квазиморфизм',
      );
      expect(reply.status).toBe(201);

      for (const extra of [{}, { limit: '1' }] as Record<string, string>[]) {
        const page = await search(f.slug, q, DEFAULT_AUTHOR_ID, extra);
        expect(page.approximate).toBe(approximate);
        expect(page.items.map((hit) => hit.id)).toEqual([root.id]);
        expect(page.nextCursor).toBeNull();
      }
    },
  );

  it('does not find a deleted message', async () => {
    const f = await fixture();
    const message = await send(f.publicChannelId, 'temporary credentials leaked');
    expect(await foundIds(f.slug, 'credentials')).toEqual([message.id]);

    const response = await deleteMessage(stand.apps[0]!, f.publicChannelId, message.id);
    expect(response.status).toBe(200);

    expect(await foundIds(f.slug, 'credentials')).toEqual([]);
  });

  it('finds an edited message by its new text and not by the old one', async () => {
    const f = await fixture();
    const message = await send(f.publicChannelId, 'meeting on monday');

    const response = await patchMessage(
      stand.apps[0]!,
      f.publicChannelId,
      message.id,
      'meeting on **friday**',
      message.version,
    );
    expect(response.status).toBe(200);

    expect(await foundIds(f.slug, 'monday')).toEqual([]);
    expect(await foundIds(f.slug, 'friday')).toEqual([message.id]);
    const [hit] = (await search(f.slug, 'friday')).items;
    expect(hit?.text).toBe('meeting on friday');
    expect(hit?.editedAt).not.toBeNull();
  });

  it('finds messages written before the search, and the backfill re-projects their text', async () => {
    const f = await fixture();
    // A row as UL-183 wrote it: body_text is the body verbatim, link address included.
    const body = 'старое **сообщение** со [ссылкой](https://legacy-host.example/x)';
    const old = await stand.prisma.message.create({
      data: {
        channelId: f.publicChannelId,
        seq: 1n,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUIDv7(),
        body,
        bodyText: body,
      },
    });
    await stand.prisma.channel.update({ where: { id: f.publicChannelId }, data: { lastSeq: 1n } });
    const deleted = await stand.prisma.message.create({
      data: {
        channelId: f.publicChannelId,
        seq: 2n,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUIDv7(),
        body: '',
        bodyText: '',
        deletedAt: new Date(),
      },
    });

    expect(await foundIds(f.slug, 'сообщения')).toEqual([old.id]);
    expect(await foundIds(f.slug, 'legacy-host.example')).toEqual([old.id]);

    expect(await backfillBodyText(stand.prisma, 1)).toBe(1);

    expect(await foundIds(f.slug, 'сообщения')).toEqual([old.id]);
    expect(await foundIds(f.slug, 'legacy-host.example')).toEqual([]);
    const rows = await stand.prisma.message.findMany({
      where: { id: { in: [old.id, deleted.id] } },
      orderBy: { seq: 'asc' },
      select: { bodyText: true, version: true },
    });
    expect(rows).toEqual([
      { bodyText: 'старое сообщение со ссылкой', version: 1 },
      { bodyText: '', version: 1 },
    ]);
    // A second run finds nothing left to change.
    expect(await backfillBodyText(stand.prisma)).toBe(0);
  });

  it.each([
    '"',
    "'",
    '\\',
    '(',
    ')',
    '!',
    '&',
    '|',
    ':*',
    '<->',
    '-',
    'or',
    '"unterminated',
    "'; DROP TABLE messages; --",
    '!!(a & | b',
    '%_%',
    '🙂',
    'и the a',
  ])('answers 200 to the query %j', async (q) => {
    const f = await fixture();
    await send(f.publicChannelId, 'anything at all');
    const response = await searchRaw(f.slug, { q });
    expect(response.status).toBe(200);
    expect(SearchMessagesResponseSchema.parse(await response.json()).items).toEqual([]);
  });

  it('pages through the hits with the cursor, without gaps or repeats', async () => {
    const f = await fixture();
    const sent = [];
    for (let i = 0; i < 5; i++)
      sent.push(await send(f.publicChannelId, `standup note ${String(i)}`));

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: SearchMessagesResponse = await search(f.slug, 'standup', DEFAULT_AUTHOR_ID, {
        limit: '2',
        ...(cursor === null ? {} : { cursor }),
      });
      seen.push(...page.items.map((hit) => hit.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < 10);

    expect(pages).toBe(3);
    // Equal rank: newest first.
    expect(seen).toEqual(sent.map((message) => message.id).reverse());
  });

  it('ranks a better match first', async () => {
    const f = await fixture();
    const weak = await send(f.publicChannelId, 'cache mentioned once among many other words here');
    const strong = await send(f.publicChannelId, 'cache cache: the cache is stale');
    expect(await foundIds(f.slug, 'cache')).toEqual([strong.id, weak.id]);
  });

  it.each([
    [{}, 'q'],
    [{ q: '' }, 'q'],
    [{ q: 'a'.repeat(201) }, 'q'],
    [{ q: 'a', cursor: 'nope' }, 'cursor'],
    [{ q: 'a', limit: '51' }, 'limit'],
  ])('rejects the query %j with a validation error on %s', async (query, path) => {
    const f = await fixture();
    const response = await searchRaw(f.slug, query);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { code: string; issues: { path: string }[] };
    expect(body.code).toBe('validation.failed');
    expect(body.issues.map((issue) => issue.path)).toContain(path);
  });

  it('requires authentication', async () => {
    const f = await fixture();
    const response = await fetch(
      `${await stand.apps[0]!.getUrl()}/api/workspaces/${f.slug}/search/messages?q=x`,
    );
    expect(response.status).toBe(401);
  });

  describe('trigram fallback (UL-367)', () => {
    it.each([
      // A typo the Russian stemmer does not fold away: «миграция» stems to «миграц», «мигрция»
      // to «мигрц», so full text misses it (a dropped letter in the ending, like «деплй» for
      // «деплой», stems the same and is found by full text already).
      ['a typo', 'Сегодня миграция базы', 'мигрция'],
      ['a part of an identifier', 'call useConnectionStore() before render', 'ConnectionStore'],
      [
        'a part of an identifier in another case',
        'call useConnectionStore() before render',
        'connectionstore',
      ],
    ])('finds %s when full-text search finds nothing', async (_, body, q) => {
      const f = await fixture();
      const message = await send(f.publicChannelId, body);
      const page = await search(f.slug, q);
      expect(page.approximate).toBe(true);
      expect(page.items.map((hit) => hit.id)).toEqual([message.id]);
    });

    it('is not used when full-text search finds something', async () => {
      const f = await fixture();
      const exact = await send(f.publicChannelId, 'миграция готова');
      await send(f.publicChannelId, 'мигрция с опечаткой');
      const page = await search(f.slug, 'миграция');
      expect(page.approximate).toBe(false);
      expect(page.items.map((hit) => hit.id)).toEqual([exact.id]);
    });

    it('keeps the access rules: a private channel is not found through it by outsiders', async () => {
      const f = await fixture();
      const insider = await member(f);
      const outsider = await member(f);
      const outsideProject = await member(f, { project: false });
      const removed = await member(f);
      const channelId = await privateChannel(f, [insider, removed]);
      const message = await send(channelId, 'migrate useSecretVaultClient now');
      await stand.prisma.channelMember.delete({
        where: { channelId_userId: { channelId, userId: removed } },
      });

      for (const userId of [DEFAULT_AUTHOR_ID, insider]) {
        const page = await search(f.slug, 'SecretVault', userId);
        expect(page).toMatchObject({ approximate: true });
        expect(page.items.map((hit) => hit.id)).toEqual([message.id]);
      }
      for (const userId of [outsider, outsideProject, removed]) {
        expect((await search(f.slug, 'SecretVault', userId)).items).toEqual([]);
      }
    });

    it('does not find a deleted message', async () => {
      const f = await fixture();
      const message = await send(f.publicChannelId, 'useDeletedThing here');
      expect(await foundIds(f.slug, 'DeletedThing')).toEqual([message.id]);
      expect((await deleteMessage(stand.apps[0]!, f.publicChannelId, message.id)).status).toBe(200);
      expect(await foundIds(f.slug, 'DeletedThing')).toEqual([]);
    });

    it('checks deleted_at itself, not only the emptied text', async () => {
      const f = await fixture();
      const message = await send(f.publicChannelId, 'useTombstoneThing here');
      // Soft delete also empties body_text; here the text stays, so only the predicate hides it.
      await stand.prisma.message.update({
        where: { id: message.id },
        data: { deletedAt: new Date() },
      });
      expect(await foundIds(f.slug, 'TombstoneThing')).toEqual([]);
    });

    it('finds nothing for a query of stop words only, instead of every similar word', async () => {
      const f = await fixture();
      // «потому» is a Russian stop word: full text has nothing to look for, while similarity
      // would match the message by «потомучто».
      await send(f.publicChannelId, 'потомучто релиз сдвинули');
      expect((await search(f.slug, 'потому')).items).toEqual([]);
    });

    it('is not used for a query shorter than three letters', async () => {
      const f = await fixture();
      // Full text does not match `ab` against `abx`; similarity would, but `ab` has too few
      // letters for the fallback to run.
      await send(f.publicChannelId, 'abx abx abx');
      expect(await search(f.slug, 'ab')).toEqual({
        items: [],
        nextCursor: null,
        approximate: false,
      });
    });

    it('pages through its hits and stays approximate on every page', async () => {
      const f = await fixture();
      const sent = [];
      for (let i = 0; i < 3; i++) {
        sent.push(await send(f.publicChannelId, `useWidgetFactory variant ${String(i)}`));
      }
      const first = await search(f.slug, 'WidgetFactory', DEFAULT_AUTHOR_ID, { limit: '2' });
      expect(first.approximate).toBe(true);
      expect(first.nextCursor).not.toBeNull();
      const second = await search(f.slug, 'WidgetFactory', DEFAULT_AUTHOR_ID, {
        limit: '2',
        cursor: first.nextCursor!,
      });
      expect(second).toMatchObject({ approximate: true, nextCursor: null });
      expect(new Set([...first.items, ...second.items].map((hit) => hit.id))).toEqual(
        new Set(sent.map((message) => message.id)),
      );
    });
  });

  describe('filters (UL-364)', () => {
    async function at(messageId: string, createdAt: string) {
      await stand.prisma.message.update({
        where: { id: messageId },
        data: { createdAt: new Date(createdAt) },
      });
    }

    it('a foreign channel id in the filter gives an empty page, not an error', async () => {
      const f = await fixture();
      const outsider = await member(f);
      const secret = await privateChannel(f);
      await send(secret, 'filtered secret');
      await send(f.publicChannelId, 'filtered public');

      const response = await searchRaw(f.slug, { q: 'filtered', channelIds: secret }, outsider);
      expect(response.status).toBe(200);
      expect(SearchMessagesResponseSchema.parse(await response.json()).items).toEqual([]);
      // The same for a channel id that does not exist at all: the answers are indistinguishable.
      const missing = await searchRaw(
        f.slug,
        { q: 'filtered', channelIds: randomUUIDv7() },
        outsider,
      );
      expect(missing.status).toBe(200);
      expect(SearchMessagesResponseSchema.parse(await missing.json()).items).toEqual([]);
    });

    it('narrows to the requested channels', async () => {
      const f = await fixture();
      const other = await privateChannel(f);
      const inPublic = await send(f.publicChannelId, 'release checklist');
      const inOther = await send(other, 'release checklist');
      const app = stand.apps[0]!;
      const both = new URLSearchParams([
        ['q', 'release'],
        ['channelIds', f.publicChannelId],
        ['channelIds', other],
      ]);
      const response = await fetch(
        `${await app.getUrl()}/api/workspaces/${f.slug}/search/messages?${both.toString()}`,
        { headers: { authorization: await authorization(app) } },
      );
      const page = SearchMessagesResponseSchema.parse(await response.json());
      expect(new Set(page.items.map((hit) => hit.id))).toEqual(new Set([inPublic.id, inOther.id]));
      const one = await search(f.slug, 'release', DEFAULT_AUTHOR_ID, { channelIds: other });
      expect(one.items.map((hit) => hit.id)).toEqual([inOther.id]);
    });

    it('narrows to a project', async () => {
      const f = await fixture();
      const project = await stand.prisma.project.create({
        data: {
          workspaceId: f.workspaceId,
          key: 'OPS',
          name: 'ops',
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
        },
      });
      const opsChannel = await stand.prisma.channel.create({
        data: {
          type: 'PUBLIC',
          name: `it-ops-${randomUUID()}`,
          createdById: DEFAULT_AUTHOR_ID,
          workspaceId: f.workspaceId,
          projectId: project.id,
        },
      });
      await send(f.publicChannelId, 'outage report');
      const ops = await send(opsChannel.id, 'outage report');
      const page = await search(f.slug, 'outage', DEFAULT_AUTHOR_ID, { projectId: project.id });
      expect(page.items.map((hit) => hit.id)).toEqual([ops.id]);
    });

    it('narrows to an author, in the fallback too', async () => {
      const f = await fixture();
      const other = await member(f);
      const mine = await send(f.publicChannelId, 'useAuthorFilter here');
      const response = await postMessage(
        stand.apps[0]!,
        f.publicChannelId,
        'useAuthorFilter there',
        undefined,
        other,
      );
      const theirs = MessageResponse.parse(await response.json());

      const exact = await search(f.slug, 'useAuthorFilter', DEFAULT_AUTHOR_ID, { authorId: other });
      expect(exact.items.map((hit) => hit.id)).toEqual([theirs.id]);
      const fuzzy = await search(f.slug, 'AuthorFilter', DEFAULT_AUTHOR_ID, {
        authorId: DEFAULT_AUTHOR_ID,
      });
      expect(fuzzy).toMatchObject({ approximate: true });
      expect(fuzzy.items.map((hit) => hit.id)).toEqual([mine.id]);
    });

    it('keeps the date interval half-open', async () => {
      const f = await fixture();
      const before = await send(f.publicChannelId, 'sprint review');
      const first = await send(f.publicChannelId, 'sprint review');
      const last = await send(f.publicChannelId, 'sprint review');
      const after = await send(f.publicChannelId, 'sprint review');
      await at(before.id, '2026-02-28T20:59:59.999Z');
      await at(first.id, '2026-02-28T21:00:00.000Z');
      await at(last.id, '2026-03-05T20:59:59.999Z');
      await at(after.id, '2026-03-05T21:00:00.000Z');

      const page = await search(f.slug, 'sprint', DEFAULT_AUTHOR_ID, {
        from: '2026-03-01T00:00:00+03:00',
        to: '2026-03-06T00:00:00+03:00',
      });
      expect(new Set(page.items.map((hit) => hit.id))).toEqual(new Set([first.id, last.id]));
    });

    it('rejects a reversed interval with a validation error', async () => {
      const f = await fixture();
      const response = await searchRaw(f.slug, {
        q: 'x',
        from: '2026-03-06T00:00:00Z',
        to: '2026-03-01T00:00:00Z',
      });
      expect(response.status).toBe(400);
    });
  });

  describe('highlighting (UL-365)', () => {
    function marked(hit: SearchMessagesResponse['items'][number] | undefined): string[] {
      return (hit?.fragments ?? []).filter((part) => part.match).map((part) => part.text);
    }

    it('marks the word forms the query matched, and the fragments make the whole short text', async () => {
      const f = await fixture();
      await send(f.publicChannelId, 'Обсудили задачи релиза, задача на завтра');
      const [hit] = (await search(f.slug, 'задача')).items;
      expect(marked(hit)).toEqual(['задачи', 'задача']);
      expect(hit?.fragments.map((part) => part.text).join('')).toBe(hit?.text);
    });

    it('returns markup in the message as plain text, never as HTML, with only the word marked', async () => {
      const f = await fixture();
      const body = 'deploy `<script>alert(1)</script>` and <img src=x onerror=alert(1)> now';
      await send(f.publicChannelId, body);
      const [hit] = (await search(f.slug, 'deploy')).items;
      expect(marked(hit)).toEqual(['deploy']);
      const shown = hit?.fragments.map((part) => part.text).join('') ?? '';
      expect(shown).toBe(hit?.text);
      expect(shown).toContain('<script>alert(1)</script>');
      expect(shown).not.toContain('&lt;');
      expect(shown).not.toMatch(/<\/?(?:b|mark)>/);
    });

    it.each([
      ['a short message', 0],
      ['the passage of a long message', 80],
    ])('keeps angle brackets of the text and of a name in %s', async (_, words) => {
      const f = await fixture();
      const ann = await member(f);
      await stand.prisma.user.update({ where: { id: ann }, data: { name: 'Ann <b>Lee</b>' } });
      const filler = 'lorem '.repeat(words);
      await send(
        f.publicChannelId,
        `${filler}\`Array<string>\` ${mentionToken(ann)} rollback \u0004 ${filler}`,
      );

      const [hit] = (await search(f.slug, 'rollback')).items;
      expect(marked(hit)).toEqual(['rollback']);
      const shown = hit?.fragments.map((part) => part.text).join('') ?? '';
      expect(shown).toContain('Array<string> @Ann <b>Lee</b> rollback');
      expect(shown).not.toContain('\u0004');
    });

    it('does not let control characters in a message pose as highlight markers', async () => {
      const f = await fixture();
      await send(f.publicChannelId, 'deploy \u0002fake\u0003 marker');
      const [hit] = (await search(f.slug, 'deploy')).items;
      expect(marked(hit)).toEqual(['deploy']);
    });

    it('cuts a long message to the passages around the matches', async () => {
      const f = await fixture();
      const filler = (word: string) => Array.from({ length: 80 }, () => word).join(' ');
      await send(f.publicChannelId, `${filler('lorem')} rollback ${filler('ipsum')}`);
      const [hit] = (await search(f.slug, 'rollback')).items;
      expect(marked(hit)).toEqual(['rollback']);
      const shown = hit?.fragments.map((part) => part.text).join('') ?? '';
      expect(shown.length).toBeLessThan(hit?.text.length ?? 0);
      expect(shown).toContain('rollback');
    });

    it('marks nothing in a similarity-fallback hit and shows its whole text', async () => {
      const f = await fixture();
      await send(f.publicChannelId, 'Сегодня миграция базы');
      const page = await search(f.slug, 'мигрция');
      expect(page.approximate).toBe(true);
      expect(page.items[0]?.fragments).toEqual([{ text: 'Сегодня миграция базы', match: false }]);
    });
  });

  describe('names of mentioned people (UL-846)', () => {
    const rename = (id: string, name: string) =>
      stand.prisma.user.update({ where: { id }, data: { name } });

    async function found(slug: string, q: string) {
      const [hit] = (await search(slug, q)).items;
      return {
        text: hit?.text,
        shown: hit?.fragments.map((part) => part.text).join(''),
        marked: hit?.fragments.filter((part) => part.match).map((part) => part.text),
      };
    }

    it('shows the current name in the text and the fragments, and keeps the match marked', async () => {
      const f = await fixture();
      const ann = await member(f);
      await rename(ann, 'Ann <b>*Lee*</b>');
      await send(f.publicChannelId, `${mentionToken(ann)} please deploy`);

      const text = '@Ann <b>*Lee*</b> please deploy';
      expect(await found(f.slug, 'deploy')).toEqual({ text, shown: text, marked: ['deploy'] });

      // The next answer has the new name; a deactivated person keeps theirs.
      await stand.prisma.user.update({
        where: { id: ann },
        data: { name: 'Anna', deactivatedAt: new Date() },
      });
      expect((await found(f.slug, 'deploy')).text).toBe('@Anna please deploy');
    });

    it('shows the name inside the passage of a long message', async () => {
      const f = await fixture();
      const ann = await member(f);
      await rename(ann, 'Anna');
      const filler = (word: string) => Array.from({ length: 80 }, () => word).join(' ');
      await send(
        f.publicChannelId,
        `${filler('lorem')} ${mentionToken(ann)} rollback ${filler('ipsum')}`,
      );

      const hit = await found(f.slug, 'rollback');
      expect(hit.marked).toEqual(['rollback']);
      expect(hit.shown).toContain('@Anna rollback');
      expect(hit.shown?.length).toBeLessThan(hit.text?.length ?? 0);
    });

    it('shows the name in a similarity-fallback hit', async () => {
      const f = await fixture();
      const ann = await member(f);
      await rename(ann, 'Anna');
      await send(f.publicChannelId, `${mentionToken(ann)} миграция базы`);

      const page = await search(f.slug, 'мигрция');
      expect(page.approximate).toBe(true);
      expect(page.items[0]?.fragments).toEqual([{ text: '@Anna миграция базы', match: false }]);
    });

    it('never names a person of another workspace, or one removed from this one', async () => {
      const [f, elsewhere] = [await fixture(), await fixture()];
      const stranger = await member(elsewhere);
      const removed = await member(f);
      await rename(stranger, 'Secret Stranger');
      await rename(removed, 'Gone Person');
      await send(
        f.publicChannelId,
        `deploy ${mentionToken(stranger)} ${mentionToken(removed)} now`,
      );
      expect((await found(f.slug, 'deploy')).text).toBe('deploy @ @Gone Person now');
      await stand.prisma.workspaceMember.delete({
        where: { workspaceId_userId: { workspaceId: f.workspaceId, userId: removed } },
      });

      const answer = JSON.stringify(await search(f.slug, 'deploy'));
      expect(answer).not.toMatch(/Secret Stranger|Gone Person/);
      expect((await found(f.slug, 'deploy')).text).toBe('deploy @ @ now');
    });
  });
});

describe('search in thread replies (UL-916)', () => {
  const REPLIES = { replies: 'true' };
  const WORD = 'квазиморфизм';

  async function reply(
    channelId: string,
    rootId: string,
    body: string,
    userId = DEFAULT_AUTHOR_ID,
  ): Promise<string> {
    const response = await postReply(
      stand.apps[0]!,
      channelId,
      rootId,
      body,
      randomUUIDv7(),
      userId,
    );
    expect(response.status).toBe(201);
    return ThreadReplyResponse.parse(await response.json()).id;
  }

  const ids = async (slug: string, q: string, extra: Record<string, string> = REPLIES) =>
    (await search(slug, q, DEFAULT_AUTHOR_ID, extra)).items.map((hit) => hit.id);

  it.each([
    ['full-text', WORD, false],
    ['trigram', 'квазиморфзм', true],
  ])(
    'finds a reply by %s search only with replies=true, with its root and no seq',
    async (_, q, approximate) => {
      const f = await fixture();
      const root = await send(f.publicChannelId, 'question about the release');
      const id = await reply(f.publicChannelId, root.id, `answer: ${WORD}`);

      const page = await search(f.slug, q, DEFAULT_AUTHOR_ID, REPLIES);
      expect(page.approximate).toBe(approximate);
      expect(page.items).toMatchObject([{ id, seq: null, threadRootId: root.id }]);

      const without: Record<string, string>[] = [{}, { replies: 'false' }];
      for (const extra of without) expect(await ids(f.slug, q, extra)).toEqual([]);
    },
  );

  it('gives a channel message its seq and no thread root', async () => {
    const f = await fixture();
    await send(f.publicChannelId, WORD);
    const page = await search(f.slug, WORD, DEFAULT_AUTHOR_ID, REPLIES);
    expect(page.items).toMatchObject([{ seq: '1', threadRootId: null }]);
  });

  it.each([
    ['full-text', WORD],
    ['trigram', 'квазиморфзм'],
  ])('finds the replies under a deleted root, but no deleted reply (%s)', async (_, q) => {
    const f = await fixture();
    const root = await send(f.publicChannelId, `${WORD} rootsecret`);
    const gone = await reply(f.publicChannelId, root.id, WORD);
    const kept = await reply(f.publicChannelId, root.id, WORD);
    expect((await ids(f.slug, q)).sort()).toEqual([root.id, gone, kept].sort());

    // Only the mark, with the text left in place: the query must check it itself.
    await stand.prisma.message.update({ where: { id: gone }, data: { deletedAt: new Date() } });
    const removed = await deleteMessage(stand.apps[0]!, f.publicChannelId, root.id);
    expect(removed.status).toBe(200);

    const response = await searchRaw(f.slug, { q, ...REPLIES });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('rootsecret');
    expect(SearchMessagesResponseSchema.parse(JSON.parse(text)).items).toMatchObject([
      { id: kept, seq: null, threadRootId: root.id },
    ]);
  });

  it('applies the author and date filters to the reply, not to its root', async () => {
    const f = await fixture();
    const other = await member(f);
    const root = await send(f.publicChannelId, WORD);
    const id = await reply(f.publicChannelId, root.id, WORD, other);
    await stand.prisma.message.update({
      where: { id: root.id },
      data: { createdAt: new Date('2026-03-01T12:00:00Z') },
    });
    await stand.prisma.message.update({
      where: { id },
      data: { createdAt: new Date('2026-03-10T12:00:00Z') },
    });

    expect(await ids(f.slug, WORD, { ...REPLIES, authorId: other })).toEqual([id]);
    expect(await ids(f.slug, WORD, { ...REPLIES, from: '2026-03-05T00:00:00Z' })).toEqual([id]);
    expect(await ids(f.slug, WORD, { ...REPLIES, to: '2026-03-05T00:00:00Z' })).toEqual([root.id]);
  });

  it('continues a page that mixes channel messages and replies by its cursor', async () => {
    const f = await fixture();
    const sent: string[] = [];
    const first = await send(f.publicChannelId, WORD);
    sent.push(first.id);
    sent.push(await reply(f.publicChannelId, first.id, WORD));
    sent.push((await send(f.publicChannelId, WORD)).id);
    sent.push(await reply(f.publicChannelId, first.id, WORD));
    sent.push(await reply(f.publicChannelId, first.id, WORD));

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: SearchMessagesResponse = await search(f.slug, WORD, DEFAULT_AUTHOR_ID, {
        ...REPLIES,
        limit: '2',
        ...(cursor === null ? {} : { cursor }),
      });
      seen.push(...page.items.map((hit) => hit.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < 10);

    expect(pages).toBe(3);
    // Equal rank: newest first.
    expect(seen).toEqual(sent.reverse());
  });

  it('rejects any other value of replies', async () => {
    const f = await fixture();
    const response = await searchRaw(f.slug, { q: WORD, replies: 'maybe' });
    expect(response.status).toBe(400);
  });
});
