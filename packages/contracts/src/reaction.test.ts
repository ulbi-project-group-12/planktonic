import { describe, expect, it } from 'vitest';
import { MessageResponse } from './message.js';
import {
  looksLikeEmoji,
  MessageReactionParams,
  MessageReactionsResponse,
  ReactionEmoji,
} from './reaction.js';
import { REACTION_CHANGED_EVENT, ReactionChangedEvent } from './realtime.js';

describe('ReactionEmoji', () => {
  it.each(['👍', '👍🏽', '❤️', '🎉', '👩‍💻', '🇺🇦', '👨‍👩‍👧‍👦'])('accepts %s', (value) => {
    expect(ReactionEmoji.safeParse(value).success).toBe(true);
  });

  it.each(['', 'a', ':+1:', '👍👍', '👍 ', ' 👍', '1', '<script>', 7])('rejects %j', (value) => {
    expect(ReactionEmoji.safeParse(value).success).toBe(false);
  });

  it.each(['1️⃣', '#️⃣', '*️⃣'])('accepts the keycap %s', (value) => {
    expect(ReactionEmoji.safeParse(value).success).toBe(true);
  });
});

describe('looksLikeEmoji (the check without the v flag)', () => {
  it.each(['👍', '👍🏽', '❤️', '👩‍💻', '1️⃣', '#️⃣', '*️⃣'])('accepts %s', (value) => {
    expect(looksLikeEmoji(value)).toBe(true);
  });

  it.each(['a', '1', '1️⃣1', '11️⃣', ':+1:', '👍 '])('rejects %j', (value) => {
    expect(looksLikeEmoji(value)).toBe(false);
  });
});

describe('MessageReactionParams', () => {
  const ids = {
    channelId: '00000000-0000-7000-8000-000000000001',
    messageId: '00000000-0000-7000-8000-000000000002',
  };

  it('takes both ids and one emoji', () => {
    expect(MessageReactionParams.safeParse({ ...ids, emoji: '🚀' }).success).toBe(true);
    expect(MessageReactionParams.safeParse({ ...ids, emoji: 'rocket' }).success).toBe(false);
    expect(MessageReactionParams.safeParse({ ...ids, messageId: 'x', emoji: '🚀' }).success).toBe(
      false,
    );
  });
});

describe('MessageReactionsResponse', () => {
  it('requires a positive count and the mine flag', () => {
    const messageId = '00000000-0000-7000-8000-000000000002';
    expect(
      MessageReactionsResponse.safeParse({
        messageId,
        reactions: [{ emoji: '👍', count: 2, mine: true }],
      }).success,
    ).toBe(true);
    expect(MessageReactionsResponse.safeParse({ messageId, reactions: [] }).success).toBe(true);
    expect(
      MessageReactionsResponse.safeParse({
        messageId,
        reactions: [{ emoji: '👍', count: 0, mine: false }],
      }).success,
    ).toBe(false);
    expect(
      MessageReactionsResponse.safeParse({ messageId, reactions: [{ emoji: '👍', count: 1 }] })
        .success,
    ).toBe(false);
  });
});

describe('MessageResponse.reactions', () => {
  const message = {
    id: '00000000-0000-7000-8000-000000000003',
    seq: '7',
    channelId: '00000000-0000-7000-8000-000000000001',
    authorId: '00000000-0000-7000-8000-000000000002',
    clientMsgId: '019a8f00-0000-7000-8000-000000000004',
    body: 'hello',
    createdAt: '2026-11-16T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };

  it('is optional and carries the chips', () => {
    expect(MessageResponse.safeParse(message).success).toBe(true);
    expect(
      MessageResponse.safeParse({
        ...message,
        reactions: [{ emoji: '🎉', count: 1, mine: false }],
      }).success,
    ).toBe(true);
    expect(
      MessageResponse.safeParse({ ...message, reactions: [{ emoji: '🎉', count: 1 }] }).success,
    ).toBe(false);
  });
});

describe('ReactionChangedEvent (UL-247)', () => {
  const event = {
    channelId: '00000000-0000-7000-8000-000000000001',
    messageId: '00000000-0000-7000-8000-000000000003',
    actorId: '00000000-0000-7000-8000-000000000002',
    emoji: '👍',
    added: true,
    actorReacted: true,
    reactions: [
      { emoji: '👍', count: 2 },
      { emoji: '🎉', count: 1 },
    ],
  };

  it('is named reaction:changed', () => {
    expect(REACTION_CHANGED_EVENT).toBe('reaction:changed');
  });

  it('carries the actor, the change and the full counts', () => {
    expect(ReactionChangedEvent.parse(event)).toEqual(event);
    expect(
      ReactionChangedEvent.parse({ ...event, added: false, actorReacted: false, reactions: [] })
        .reactions,
    ).toEqual([]);
  });

  it('has no per-reader mine and rejects an empty chip', () => {
    expect(
      ReactionChangedEvent.safeParse({ ...event, reactions: [{ emoji: '👍', count: 0 }] }).success,
    ).toBe(false);
    expect(ReactionChangedEvent.safeParse({ ...event, emoji: 'ok' }).success).toBe(false);
  });
});
