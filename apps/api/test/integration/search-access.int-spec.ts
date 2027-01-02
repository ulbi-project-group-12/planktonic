// Access rules of message search, negative cases (UL-369, TZ-BE-20): a message the caller may not
// read is never found — not by full-text search and not by the similarity fallback (UL-367) —
// and the answer gives no hint that it exists. Every case first proves that the message IS found
// by someone allowed to read it with the very same request, so an empty answer can only come
// from the access check. Run with `pnpm --filter @app/api test:integration`.
//
// The table is meant to be reused by the access audit (UL-423).
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { deleteMessage, postReply } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { type SearchFixture, type SearchParams, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});

const { fixture, member, privateChannel, conversation, send, searchRaw, search } =
  searchHelpers(stand);

/** What one case arranges: who searches, with which filter, and what takes their access away. */
interface AccessCase {
  messageId: string;
  /** Allowed to read the message: finds it with the same request (the control). */
  reader: string;
  /** Searches after `revoke` and must find nothing. */
  viewer: string;
  filter?: SearchParams;
  /** Runs between the control and the check; `undefined` when access was never there. */
  revoke?: () => Promise<void>;
}

type Arrange = (f: SearchFixture, body: string) => Promise<AccessCase>;

const CASES: [string, Arrange][] = [
  [
    'a workspace member outside the project, for a public channel of it',
    async (f, body) => {
      const message = await send(f.publicChannelId, body);
      return {
        messageId: message.id,
        reader: DEFAULT_AUTHOR_ID,
        viewer: await member(f, { project: false }),
      };
    },
  ],
  [
    'a project member not invited to a private channel',
    async (f, body) => {
      const insider = await member(f);
      const message = await send(await privateChannel(f, [insider]), body);
      return { messageId: message.id, reader: insider, viewer: await member(f) };
    },
  ],
  [
    'a member removed from a private channel',
    async (f, body) => {
      const removed = await member(f);
      const channelId = await privateChannel(f, [removed]);
      const message = await send(channelId, body);
      return {
        messageId: message.id,
        // Found by the removed member themself while still a member.
        reader: removed,
        viewer: removed,
        revoke: async () => {
          await stand.prisma.channelMember.delete({
            where: { channelId_userId: { channelId, userId: removed } },
          });
        },
      };
    },
  ],
  [
    'a workspace member outside a DM',
    async (f, body) => {
      const peer = await member(f);
      const message = await send(await conversation(f, 'DM', [peer]), body);
      return { messageId: message.id, reader: peer, viewer: await member(f) };
    },
  ],
  [
    'a workspace member outside a group conversation',
    async (f, body) => {
      const peer = await member(f);
      const other = await member(f);
      const message = await send(await conversation(f, 'GROUP', [peer, other]), body);
      return { messageId: message.id, reader: other, viewer: await member(f) };
    },
  ],
  [
    'a deleted message, for its own author',
    async (f, body) => {
      const message = await send(f.publicChannelId, body);
      return {
        messageId: message.id,
        reader: DEFAULT_AUTHOR_ID,
        viewer: DEFAULT_AUTHOR_ID,
        revoke: async () => {
          const response = await deleteMessage(stand.apps[0]!, f.publicChannelId, message.id);
          expect(response.status).toBe(200);
        },
      };
    },
  ],
  [
    'a foreign channelId in the filter',
    async (f, body) => {
      const channelId = await privateChannel(f);
      const message = await send(channelId, body);
      return {
        messageId: message.id,
        reader: DEFAULT_AUTHOR_ID,
        viewer: await member(f),
        filter: { channelIds: channelId },
      };
    },
  ],
  [
    'a foreign channelId next to a readable one in the filter',
    async (f, body) => {
      const channelId = await privateChannel(f);
      const message = await send(channelId, body);
      return {
        messageId: message.id,
        reader: DEFAULT_AUTHOR_ID,
        viewer: await member(f),
        filter: { channelIds: [f.publicChannelId, channelId] },
      };
    },
  ],
];

/**
 * A word no other message in the database has, so a hit can only be the case's message. It mixes
 * letters and digits, so the parser keeps it whole as one token and does not stem it.
 */
function uniqueWord(): string {
  return `zq7${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

/**
 * How the case's word is searched. Full text takes the word itself; the fallback takes it without
 * its last letter, which full text does not match (another lexeme) but similarity does, so the
 * hits come from the trigram branch and the answer is `approximate`.
 */
const MODES = [
  { mode: 'full-text search', query: (word: string) => word, approximate: false },
  {
    mode: 'the similarity fallback',
    query: (word: string) => word.slice(0, -1),
    approximate: true,
  },
] as const;

describe('search access (UL-369)', () => {
  describe.each(MODES)('through $mode', ({ query, approximate }) => {
    it.each(CASES)('finds nothing for %s', async (_, arrange) => {
      const f = await fixture();
      const word = uniqueWord();
      const access = await arrange(f, `release checklist ${word} attached`);
      const q = query(word);
      const extra = access.filter ?? {};

      const control = await search(f.slug, q, access.reader, extra);
      expect(control.items.map((hit) => hit.id)).toEqual([access.messageId]);
      expect(control.approximate).toBe(approximate);

      await access.revoke?.();

      const response = await searchRaw(f.slug, { q, ...extra }, access.viewer);
      expect(response.status).toBe(200);
      const page = (await response.json()) as { items: unknown[]; nextCursor: unknown };
      expect(page.items).toEqual([]);
      expect(page.nextCursor).toBeNull();
    });
  });

  it.each(MODES)(
    'hides a private channel from an impersonation session through $mode (ADR-0007 §7.3)',
    async ({ query }) => {
      const f = await fixture();
      const word = uniqueWord();
      const insider = await member(f);
      const hidden = await send(await privateChannel(f, [insider]), `release checklist ${word} x`);
      const shown = await send(f.publicChannelId, `release checklist ${word} y`);
      const q = query(word);

      // The control: the user themself finds both.
      const own = await search(f.slug, q, insider);
      expect(own.items.map((hit) => hit.id).sort()).toEqual([hidden.id, shown.id].sort());

      const session = await impersonate(stand, insider);
      const response = await searchRaw(f.slug, { q }, undefined, session);
      expect(response.status).toBe(200);
      const page = (await response.json()) as { items: { id: string }[] };
      // The public message proves the session searches at all; the private one is gone.
      expect(page.items.map((hit) => hit.id)).toEqual([shown.id]);
    },
  );

  it.each(MODES)(
    'answers someone outside the workspace through $mode exactly as for a missing workspace',
    async ({ query }) => {
      const f = await fixture();
      const word = uniqueWord();
      await send(f.publicChannelId, `release checklist ${word} attached`);
      const stranger = await member(await fixture());
      const q = query(word);

      const foreign = await searchRaw(f.slug, { q }, stranger);
      const missing = await searchRaw(`it-${randomUUID()}`, { q }, stranger);
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(await foreign.json()).toEqual(await missing.json());
    },
  );
});

// A thread reply is a hit of its own (UL-916): it is read exactly by whoever reads its channel, and
// a support session finds nothing under a pull request message.
describe('search access to thread replies (UL-916)', () => {
  /** A reply by the seeded author, who is in every channel of these cases. */
  async function reply(channelId: string, rootId: string, body: string): Promise<string> {
    const response = await postReply(stand.apps[0]!, channelId, rootId, body);
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }

  async function found(
    slug: string,
    q: string,
    viewer: string | undefined,
    session?: string,
  ): Promise<string[]> {
    const response = await searchRaw(slug, { q, replies: 'true' }, viewer, session);
    expect(response.status).toBe(200);
    const page = (await response.json()) as { items: { id: string }[] };
    return page.items.map((hit) => hit.id);
  }

  describe.each(MODES)('through $mode', ({ query }) => {
    it('finds a reply of a private channel only while the reader is its member', async () => {
      const f = await fixture();
      const word = uniqueWord();
      const insider = await member(f);
      const channelId = await privateChannel(f, [insider]);
      const root = await send(channelId, 'question');
      const id = await reply(channelId, root.id, `release checklist ${word} attached`);
      const q = query(word);

      expect(await found(f.slug, q, insider)).toEqual([id]);
      expect(await found(f.slug, q, await member(f))).toEqual([]);

      await stand.prisma.channelMember.delete({
        where: { channelId_userId: { channelId, userId: insider } },
      });
      expect(await found(f.slug, q, insider)).toEqual([]);
    });

    it('finds no reply under a pull request message for a support session', async () => {
      const f = await fixture();
      const word = uniqueWord();
      const reader = await member(f);
      const plain = await send(f.publicChannelId, 'question');
      const pull = await send(f.publicChannelId, 'pull request');
      await stand.prisma.message.update({ where: { id: pull.id }, data: { kind: 'GITHUB' } });
      const shown = await reply(f.publicChannelId, plain.id, `release ${word} plain`);
      const hidden = await reply(f.publicChannelId, pull.id, `release ${word} pull`);
      const q = query(word);

      // The control: the user themself finds both.
      expect((await found(f.slug, q, reader)).sort()).toEqual([shown, hidden].sort());

      const session = await impersonate(stand, reader);
      expect(await found(f.slug, q, undefined, session)).toEqual([shown]);

      // Deleting the pull request message opens nothing: its thread stays what it was.
      await stand.prisma.message.update({
        where: { id: pull.id },
        data: { deletedAt: new Date(), body: '', bodyText: '' },
      });
      expect((await found(f.slug, q, reader)).sort()).toEqual([shown, hidden].sort());
      expect(await found(f.slug, q, undefined, session)).toEqual([shown]);
    });
  });
});
