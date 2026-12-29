// UL-946: which messages may become sources of a prompt, on real Postgres. A case where a text is
// left out first proves that the same call finds it, or that a message beside it is found.
import { beforeEach, describe, expect, it } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { AiSourcesRepository } from '../../src/modules/ai/ai-sources.repository.js';
import { AiMessageSources } from '../../src/modules/ai/sources/ai-message-sources.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { patchMessage } from './support/http.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, member, privateChannel, conversation, send } = searchHelpers(stand);

let sources: AiMessageSources;
let f: SearchFixture;

beforeEach(async () => {
  sources = new AiMessageSources(
    new AiSourcesRepository(stand.prisma as unknown as PrismaService),
    stand.apps[0]!.get(AccessService),
  );
  f = await fixture();
});

/** What `userId` gets for these messages: the words of each source, as the model would see them. */
async function texts(ids: string[], userId = DEFAULT_AUTHOR_ID, workspaceId = f.workspaceId) {
  const docs = await sources.read({ userId, workspaceId }, ids);
  return docs.map(({ data }) => [data.text, ...('forwarded' in data ? [data.forwarded] : [])]);
}

describe('messages as sources of a prompt (UL-946)', () => {
  it('reads the live row: the new text of an edited message, nothing of a deleted one', async () => {
    const edited = await send(f.publicChannelId, 'old words');
    const deleted = await send(f.publicChannelId, 'deleted words');
    const ids = [deleted.id, edited.id];
    expect(await texts(ids)).toEqual([['deleted words'], ['old words']]);

    const patched = await patchMessage(
      stand.apps[0]!,
      f.publicChannelId,
      edited.id,
      'new words',
      edited.version,
    );
    expect(patched.status).toBe(200);
    // The text is left in place to prove that the tombstone alone keeps it out.
    await stand.prisma.message.update({
      where: { id: deleted.id },
      data: { deletedAt: new Date() },
    });

    expect(await texts(ids)).toEqual([['new words']]);
  });

  it('gives a message of a private channel to its members only, and only while they are', async () => {
    const [insider, outsider] = [await member(f), await member(f)];
    const channelId = await privateChannel(f, [insider]);
    const ids = [
      (await send(channelId, 'private words')).id,
      (await send(f.publicChannelId, 'public words')).id,
    ];

    expect(await texts(ids, insider)).toEqual([['private words'], ['public words']]);
    expect(await texts(ids, outsider)).toEqual([['public words']]);

    await stand.prisma.channelMember.deleteMany({ where: { channelId, userId: insider } });
    expect(await texts(ids, insider)).toEqual([['public words']]);
  });

  it('gives nothing of another workspace of the same person', async () => {
    const other = await fixture();
    const { id } = await send(other.publicChannelId, 'words from elsewhere');

    expect(await texts([id], DEFAULT_AUTHOR_ID, other.workspaceId)).toHaveLength(1);
    expect(await texts([id])).toEqual([]);
  });

  it('leaves out conversations and the messages about pull requests', async () => {
    const [first, second] = [await member(f), await member(f)];
    const direct = await conversation(f, 'DM', [first]);
    const group = await conversation(f, 'GROUP', [first, second]);
    const pullRequest = await send(f.publicChannelId, 'repository words');
    const ids = [
      (await send(direct, 'direct words')).id,
      (await send(group, 'group words')).id,
      pullRequest.id,
    ];
    expect(await texts(ids)).toEqual([['repository words']]);

    await stand.prisma.message.update({
      where: { id: pullRequest.id },
      data: { kind: 'GITHUB' },
    });
    expect(await texts(ids)).toEqual([]);
  });

  it('gives a message of a standup like one a person wrote', async () => {
    const { id } = await send(f.publicChannelId, 'standup words');
    await stand.prisma.message.update({ where: { id }, data: { kind: 'STANDUP' } });

    expect(await texts([id])).toEqual([['standup words']]);
  });

  it('keeps a forwarded text only when it came from a channel of the workspace', async () => {
    const [first, second] = [await member(f), await member(f)];
    const origins = {
      public: f.publicChannelId,
      private: await privateChannel(f),
      direct: await conversation(f, 'DM', [first]),
      group: await conversation(f, 'GROUP', [first, second]),
      foreign: (await fixture()).publicChannelId,
      unknown: null,
    };
    const ids: string[] = [];
    for (const [name, forwardedChannelId] of Object.entries(origins)) {
      const { id } = await send(f.publicChannelId, `note on ${name}`);
      await stand.prisma.message.update({
        where: { id },
        data: { forwardedBody: `words of ${name}`, forwardedChannelId },
      });
      ids.push(id);
    }

    expect(await texts(ids)).toEqual([
      ['note on public', 'words of public'],
      ['note on private', 'words of private'],
      ['note on direct'],
      ['note on group'],
      ['note on foreign'],
      ['note on unknown'],
    ]);
  });
});
