// UL-409, STACK §7.4: a stored citation is a pointer; what it shows is decided on every read.
import { describe, expect, it, vi } from 'vitest';
import { AiCitation } from '@app/contracts';
import type { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import { AI_CITATION_TEXT_MAX_LENGTH, AiCitationAccess } from './ai-citation-access.js';
import type { AiSourcesRepository } from './ai-sources.repository.js';
import { storedCitation } from './sources/ai-citations.js';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ROOT = id(1);
const REPLY = id(2);
const OPEN = id(10);
const CLOSED = id(11);

const storedMessageCitation = (n: number, messageId: string) =>
  storedCitation(n, { type: 'MESSAGE', id: messageId });

function message(messageId: string, change: object = {}) {
  return {
    id: messageId,
    channelId: OPEN,
    parentId: null,
    deletedAt: null,
    kind: 'USER',
    bodyText: 'Move the launch',
    channel: { workspace: { slug: 'team' } },
    ...change,
  };
}

function setup(messages: object[]) {
  const findCitedMessages = vi.fn().mockResolvedValue(messages);
  const can = vi.fn((_user: object, _permission: string, scope: { channelId: string }) =>
    Promise.resolve(scope.channelId === OPEN),
  );
  const access = new AiCitationAccess(
    { findCitedMessages } as unknown as AiSourcesRepository,
    { can } as unknown as AccessService,
  );
  return { access, can, findCitedMessages };
}

describe('AiCitationAccess', () => {
  it('links a message the reader may open, a reply together with its thread', async () => {
    const { access, can } = setup([
      message(ROOT, { bodyText: 'x'.repeat(AI_CITATION_TEXT_MAX_LENGTH + 1) }),
      message(REPLY, { parentId: ROOT }),
    ]);

    const citations = await access.forReader('user-1', [
      storedMessageCitation(1, ROOT),
      storedMessageCitation(4, REPLY),
    ]);

    const channel = `/workspaces/team/channels/${OPEN}`;
    expect(citations).toMatchObject([
      { n: 1, state: 'AVAILABLE', url: `${channel}?message=${ROOT}` },
      {
        n: 4,
        state: 'AVAILABLE',
        url: `${channel}?message=${REPLY}&thread=${ROOT}`,
        text: 'Move the launch',
      },
    ]);
    expect(citations[0]).toHaveProperty('text', 'x'.repeat(AI_CITATION_TEXT_MAX_LENGTH));
    for (const citation of citations) expect(AiCitation.safeParse(citation).success).toBe(true);
    expect(can).toHaveBeenCalledTimes(1);
    expect(can).toHaveBeenCalledWith({ id: 'user-1' }, 'channel.read', { channelId: OPEN });
  });

  it('hides the text of a pull request message from a support session (UL-330)', async () => {
    const { access } = setup([message(ROOT, { kind: 'GITHUB' })]);
    const read = () => access.forReader('user-1', [storedMessageCitation(1, ROOT)]);
    const support = { id: 'i', adminUserId: 'a', parentSessionId: 's' };
    await expect(ActorContext.run(read, support)).resolves.toMatchObject([
      { state: 'AVAILABLE', text: 'Not shown in a support session.' },
    ]);
    await expect(read()).resolves.toMatchObject([{ text: 'Move the launch' }]);
  });

  it('shows nothing of a closed, a missing or a deleted source', async () => {
    const { access } = setup([
      message(ROOT, { channelId: CLOSED, deletedAt: new Date() }),
      message(REPLY, { deletedAt: new Date() }),
    ]);

    const citations = await access.forReader('user-1', [
      storedMessageCitation(1, ROOT),
      storedMessageCitation(2, REPLY),
      storedMessageCitation(3, id(3)),
    ]);

    // Of a closed channel not even the deletion is told.
    expect(citations).toEqual([
      storedMessageCitation(1, ROOT),
      { n: 2, sourceType: 'MESSAGE', sourceId: REPLY, state: 'DELETED' },
      storedMessageCitation(3, id(3)),
    ]);
  });

  it('keeps a source of a type it cannot check closed', async () => {
    const { access, findCitedMessages } = setup([]);
    const task = { n: 1, sourceType: 'TASK', sourceId: ROOT } as const;

    const citations = await access.forReader('user-1', [
      { ...task, state: 'AVAILABLE', url: '/x', text: 'secret' },
    ]);

    expect(citations).toEqual([{ ...task, state: 'NO_ACCESS' }]);
    expect(findCitedMessages).not.toHaveBeenCalled();
  });
});
