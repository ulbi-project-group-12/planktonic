// UL-946: messages as sources of a prompt. Which rows the database gives is
// test/integration/ai-message-sources.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../../core/access/access.service.js';
import type { AiSourcesRepository } from '../ai-sources.repository.js';
import { AiMessageSources } from './ai-message-sources.js';

const reader = { userId: 'u', workspaceId: 'w' };
const at = new Date('2026-12-01T10:00:00.000Z');

const row = (id: string, change: object = {}) => ({
  id,
  channelId: 'c',
  bodyText: `text ${id}`,
  forwardedBody: null,
  createdAt: at,
  author: { name: 'Anna' },
  channel: { name: 'general', projectId: 'p' },
  ...change,
});

function setup(rows: object[], channelIds = ['c']) {
  const findSourceMessages = vi.fn().mockResolvedValue(rows);
  const listReadableChannelIds = vi.fn().mockResolvedValue(channelIds);
  const sources = new AiMessageSources(
    { findSourceMessages } as unknown as AiSourcesRepository,
    { listReadableChannelIds } as unknown as AccessService,
  );
  return { sources, findSourceMessages, listReadableChannelIds };
}

describe('AiMessageSources', () => {
  it('gives each found message once, in the order asked for', async () => {
    const { sources, findSourceMessages } = setup([row('a'), row('b')]);

    const docs = await sources.read(reader, ['b', 'gone', 'a', 'b']);

    expect(docs.map(({ ref }) => ref.id)).toEqual(['b', 'a']);
    expect(docs[1]).toEqual({
      ref: { type: 'MESSAGE', id: 'a' },
      channelId: 'c',
      projectId: 'p',
      data: { channel: 'general', author: 'Anna', at: at.toISOString(), text: 'text a' },
    });
    expect(findSourceMessages.mock.calls[0]!.slice(0, 2)).toEqual(['w', ['c']]);
  });

  it('reads the access and the rows anew on every call', async () => {
    const { sources, findSourceMessages, listReadableChannelIds } = setup([row('a')]);
    await sources.read(reader, ['a']);
    findSourceMessages.mockResolvedValue([row('a', { bodyText: 'edited' })]);

    expect((await sources.read(reader, ['a']))[0]!.data).toMatchObject({ text: 'edited' });

    listReadableChannelIds.mockResolvedValue([]);
    expect(await sources.read(reader, ['a'])).toEqual([]);
    expect(findSourceMessages).toHaveBeenCalledTimes(2);
  });

  it('adds a forwarded text as plain text and leaves out a message without any', async () => {
    const { sources } = setup([
      row('a', { bodyText: '', forwardedBody: '**ship** [it](https://x.test)' }),
      row('b', { bodyText: ' \n' }),
    ]);

    const docs = await sources.read(reader, ['a', 'b']);

    expect(docs.map(({ data }) => data)).toMatchObject([{ text: '', forwarded: 'ship it' }]);
  });

  it('asks nothing for no ids', async () => {
    const { sources, listReadableChannelIds } = setup([]);
    expect(await sources.read(reader, [])).toEqual([]);
    expect(listReadableChannelIds).not.toHaveBeenCalled();
  });
});
