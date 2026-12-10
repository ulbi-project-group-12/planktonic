import { describe, expect, it } from 'vitest';
import {
  formatUserMention,
  HERE_MENTION,
  MentionKind,
  mentionsHere,
  parseUserMentionIds,
} from './mention.js';
import { MENTION_NEW_EVENT, MentionNewEvent } from './realtime.js';

const ANNA = '00000000-0000-7000-8000-00000000000a';
const BORIS = '00000000-0000-7000-8000-00000000000b';

describe('user mentions', () => {
  it('formats a mention as <@id>, lowercased', () => {
    expect(formatUserMention(ANNA.toUpperCase())).toBe(`<@${ANNA}>`);
  });

  it('round-trips a formatted mention', () => {
    expect(parseUserMentionIds(`hi ${formatUserMention(ANNA)}!`)).toEqual([ANNA]);
  });

  it('returns distinct ids in order of first appearance, lowercased', () => {
    const body = `<@${BORIS}> and <@${ANNA.toUpperCase()}>, again <@${BORIS}>`;
    expect(parseUserMentionIds(body)).toEqual([BORIS, ANNA]);
  });

  it('ignores text that only looks like a mention', () => {
    const body = `@anna <@anna> <@${ANNA.slice(0, -1)}> <${ANNA}> <@ ${ANNA}> <@${ANNA}x>`;
    expect(parseUserMentionIds(body)).toEqual([]);
  });

  it('is stateless across calls (the global pattern keeps no lastIndex)', () => {
    const body = `<@${ANNA}>`;
    expect(parseUserMentionIds(body)).toEqual([ANNA]);
    expect(parseUserMentionIds(body)).toEqual([ANNA]);
  });

  it('knows the user and here kinds', () => {
    expect(MentionKind.options).toEqual(['user', 'here']);
  });
});

describe('@here', () => {
  it('is <!here> in the body', () => {
    expect(HERE_MENTION).toBe('<!here>');
    expect(mentionsHere('heads up <!here>, release at 5')).toBe(true);
  });

  it('is not the plain text @here or a lookalike', () => {
    expect(mentionsHere('@here <here> <!HERE> <! here>')).toBe(false);
  });

  it('is not a user mention', () => {
    expect(parseUserMentionIds(HERE_MENTION)).toEqual([]);
  });
});

describe('mention:new', () => {
  it('carries the kind and the full message', () => {
    const message = {
      id: '00000000-0000-7000-8000-000000000003',
      seq: '7',
      channelId: '00000000-0000-7000-8000-000000000001',
      authorId: BORIS,
      clientMsgId: '019a8f00-0000-7000-8000-000000000004',
      body: `hi <@${ANNA}>`,
      createdAt: '2026-11-16T10:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    };
    expect(MENTION_NEW_EVENT).toBe('mention:new');
    expect(MentionNewEvent.parse({ kind: 'user', message })).toEqual({ kind: 'user', message });
    expect(MentionNewEvent.parse({ kind: 'here', message }).kind).toBe('here');
    expect(() => MentionNewEvent.parse({ kind: 'channel', message })).toThrow();
  });
});
