// UL-247: REST put/take-back of a reaction → `reaction:changed` to the channel's readers after the
// commit, across two app instances in one process (shared Postgres and Redis). A no-op (a repeated
// put, a take-back of a reaction that is not there) sends nothing. Run with `pnpm test:integration`.
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { MessageResponse, REACTION_CHANGED_EVENT, ReactionChangedEvent } from '@app/contracts';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization, createChannel, postMessage } from './support/http.js';
import { recordEvents } from './support/events.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;

async function react(
  app: INestApplication,
  method: 'PUT' | 'DELETE',
  channelId: string,
  messageId: string,
  emoji: string,
): Promise<Response> {
  const url = `${await app.getUrl()}/api/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`;
  return fetch(url, { method, headers: { authorization: await authorization(app) } });
}

async function send(channelId: string): Promise<MessageResponse> {
  const response = await postMessage(apps[0]!, channelId, 'ship it?');
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

describe('reaction:changed after commit, across instances', () => {
  it('announces each real change once to readers on both replicas, and no-ops not at all', async () => {
    const channelId = await createChannel(stand.prisma);
    const message = await send(channelId);
    const here = await stand.connect(apps[0]!, 'reactor-here');
    const there = await stand.connect(apps[1]!, 'reader-there');
    const hereEvents = recordEvents(here, REACTION_CHANGED_EVENT, ReactionChangedEvent.parse);
    const thereEvents = recordEvents(there, REACTION_CHANGED_EVENT, ReactionChangedEvent.parse);

    expect((await react(apps[0]!, 'PUT', channelId, message.id, '👍')).status).toBe(200);
    // A repeated put and a take-back of a reaction that is not there change nothing.
    expect((await react(apps[1]!, 'PUT', channelId, message.id, '👍')).status).toBe(200);
    expect((await react(apps[1]!, 'DELETE', channelId, message.id, '🎉')).status).toBe(200);
    expect((await react(apps[0]!, 'DELETE', channelId, message.id, '👍')).status).toBe(200);

    await hereEvents.waitForCount(2);
    await thereEvents.waitForCount(2);
    const base = { channelId, messageId: message.id, actorId: DEFAULT_AUTHOR_ID, emoji: '👍' };
    const expected = [
      { ...base, added: true, actorReacted: true, reactions: [{ emoji: '👍', count: 1 }] },
      { ...base, added: false, actorReacted: false, reactions: [] },
    ];
    expect(hereEvents.events).toEqual(expected);
    expect(thereEvents.events).toEqual(expected);
  });
});
