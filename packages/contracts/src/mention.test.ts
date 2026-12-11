import { describe, expect, it } from 'vitest';
import {
  HERE_MENTION,
  MENTION_NEW_EVENT,
  MentionKind,
  MentionNewEvent,
  mentionedUserIds,
  mentionsHere,
  mentionToken,
} from './index.js';

const ANN = '0190a6f2-7c4e-7a10-8b2a-0123456789ab';
const BOB = '0190a6f2-7c4e-7a10-8b2a-ba9876543210';

describe('mentionToken', () => {
  it('wraps a lower-cased id', () => {
    expect(mentionToken(ANN.toUpperCase())).toBe(`<@${ANN}>`);
  });
});

describe('mentionedUserIds', () => {
  it('reads every token, distinct and lower-cased, in order of first appearance', () => {
    const body = `hi ${mentionToken(BOB)} and <@${ANN.toUpperCase()}>, ${mentionToken(BOB)} again`;
    expect(mentionedUserIds(body)).toEqual([BOB, ANN]);
  });

  it('is empty without tokens', () => {
    expect(mentionedUserIds('hello @ann')).toEqual([]);
  });

  it.each([
    '<@ann>',
    `<@${ANN.slice(0, -1)}>`,
    `<@ ${ANN}>`,
    `<@${ANN}`,
    `@${ANN}`,
    `<@${ANN.replaceAll('-', '')}>`,
  ])('ignores the malformed token %j', (body) => {
    expect(mentionedUserIds(body)).toEqual([]);
  });

  it('can be called again on the same body (the pattern is global, its state is not kept)', () => {
    const body = mentionToken(ANN);
    expect(mentionedUserIds(body)).toEqual([ANN]);
    expect(mentionedUserIds(body)).toEqual([ANN]);
  });
});

describe('@here (UL-235)', () => {
  it('is the token <!here>', () => {
    expect(HERE_MENTION).toBe('<!here>');
    expect(mentionsHere('heads up <!here>, release at 5')).toBe(true);
  });

  it('is not a hand-typed @here or a lookalike', () => {
    expect(mentionsHere('@here <here> <!HERE> <! here> <@here>')).toBe(false);
  });

  it('is not a user mention', () => {
    expect(mentionedUserIds(HERE_MENTION)).toEqual([]);
  });
});

describe('MentionNewEvent', () => {
  it('names the event and accepts the payload', () => {
    expect(MENTION_NEW_EVENT).toBe('mention:new');
    expect(MentionKind.options).toEqual(['USER', 'HERE']);
    expect(
      MentionNewEvent.parse({
        channelId: ANN,
        messageId: BOB,
        seq: '1',
        authorId: ANN,
        kind: 'HERE',
      }).kind,
    ).toBe('HERE');
    const event = {
      channelId: ANN,
      messageId: BOB,
      seq: '42',
      authorId: ANN,
      kind: 'USER',
    };
    expect(MentionNewEvent.parse(event)).toEqual(event);
  });

  it('rejects a seq that is not a positive integer string', () => {
    const result = MentionNewEvent.safeParse({
      channelId: ANN,
      messageId: BOB,
      seq: 42,
      authorId: ANN,
      kind: 'USER',
    });
    expect(result.success).toBe(false);
  });
});
