import { describe, expect, it } from 'vitest';
import {
  ChannelMessageParams,
  ClientMsgId,
  CreateMessageBody,
  GetMessagesQuery,
  aroundSplit,
  GetMessagesResponse,
  MessageResponse,
  MessageSeq,
  UpdateMessageBody,
} from './message.js';
import { PinResponse } from './pin.js';
import { MessageDeletedEvent, MessageNewEvent, MessageUpdatedEvent } from './realtime.js';
import { SavedMessageItem } from './saved.js';
import { GetThreadResponse } from './thread.js';

describe('MessageSeq', () => {
  it.each(['1', '42', '9007199254740993'])('accepts %s', (value) => {
    expect(MessageSeq.safeParse(value).success).toBe(true);
  });

  it.each(['0', '01', '-1', '1.5', '', 7])('rejects %j', (value) => {
    expect(MessageSeq.safeParse(value).success).toBe(false);
  });
});

describe('MessageResponse', () => {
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

  it('requires seq as a string and version/editedAt/deletedAt/deletedByModerator as the contract says', () => {
    expect(MessageResponse.safeParse(message).success).toBe(true);
    expect(MessageResponse.safeParse({ ...message, seq: 7 }).success).toBe(false);
    expect(MessageResponse.safeParse({ ...message, version: '1' }).success).toBe(false);
    expect(MessageResponse.safeParse({ ...message, version: 0 }).success).toBe(false);
    expect(MessageResponse.safeParse({ ...message, editedAt: undefined }).success).toBe(false);
    expect(
      MessageResponse.safeParse({ ...message, editedAt: '2026-11-16T12:00:00.000Z' }).success,
    ).toBe(true);
    expect(MessageResponse.safeParse({ ...message, deletedAt: undefined }).success).toBe(false);
    expect(
      MessageResponse.safeParse({ ...message, deletedAt: '2026-11-16T12:30:00.000Z' }).success,
    ).toBe(true);
    expect(MessageResponse.safeParse({ ...message, deletedByModerator: undefined }).success).toBe(
      false,
    );
    expect(MessageResponse.safeParse({ ...message, deletedByModerator: 'yes' }).success).toBe(
      false,
    );
  });

  it('carries the task plaques only as key, title and a known status, optionally', () => {
    // Without the field the message parses as before: POST/PATCH answers never fill it (UL-284).
    expect(MessageResponse.safeParse(message).success).toBe(true);
    const withTasks = {
      ...message,
      tasks: [
        { key: 'WEB-12', projectKey: 'WEB', title: 'Fix the login page', status: 'TODO' },
        {
          key: 'OPS-3',
          projectKey: 'OPS',
          title: 'Second task of the same message',
          status: 'IN_PROGRESS',
        },
      ],
    };
    expect(MessageResponse.safeParse(withTasks).success).toBe(true);
    expect(
      MessageResponse.safeParse({ ...message, tasks: [{ key: 'WEB-12', title: 'x' }] }).success,
    ).toBe(false);
    expect(
      MessageResponse.safeParse({
        ...message,
        tasks: [{ key: 'WEB-12', projectKey: 'WEB', title: 'x', status: 'ARCHIVED' }],
      }).success,
    ).toBe(false);
    expect(MessageResponse.safeParse({ ...message, tasks: 'WEB-12' }).success).toBe(false);
  });
});

// Every schema that carries a channel message, so that none of them drops the mark: zod strips the
// keys a schema does not name.
describe('the mark of a pull request message (UL-1137)', () => {
  const message = {
    id: '00000000-0000-7000-8000-000000000003',
    seq: '7',
    channelId: '00000000-0000-7000-8000-000000000001',
    authorId: '00000000-0000-7000-8000-000000000002',
    clientMsgId: '019a8f00-0000-7000-8000-000000000004',
    body: '',
    createdAt: '2026-11-16T10:00:00.000Z',
    version: 2,
    editedAt: null,
    deletedAt: '2026-11-16T11:00:00.000Z',
    deletedByModerator: true,
  };
  const marked = { ...message, isPullRequest: true };
  const at = '2026-11-16T12:00:00.000Z';
  const channel = { id: message.channelId, type: 'PUBLIC', name: 'web', projectKey: 'WEB' };
  const pin = {
    channelId: message.channelId,
    messageId: message.id,
    pinnedById: message.authorId,
    pinnedAt: at,
  };

  it.each([
    ['the POST, PATCH and DELETE answer', MessageResponse, (m: object) => m],
    ['the history', GetMessagesResponse, (m: object) => ({ messages: [m], hasMore: false })],
    [
      'the thread root',
      GetThreadResponse,
      (m: object) => ({ root: m, replies: [], hasMore: false }),
    ],
    ['a pin', PinResponse, (m: object) => ({ ...pin, message: m })],
    ['a saved message', SavedMessageItem, (m: object) => ({ savedAt: at, channel, message: m })],
    ['message:new', MessageNewEvent, (m: object) => ({ message: m })],
    ['message:updated', MessageUpdatedEvent, (m: object) => ({ message: m })],
    ['message:deleted', MessageDeletedEvent, (m: object) => ({ message: m })],
  ])('stays in %s, which parses without it too', (_, schema, wrap) => {
    expect(schema.parse(wrap(marked))).toEqual(wrap(marked));
    // A server older than the field, or a cached row.
    expect(schema.parse(wrap(message))).toEqual(wrap(message));
    expect(schema.safeParse(wrap({ ...message, isPullRequest: 'yes' })).success).toBe(false);
  });
});

describe('ChannelMessageParams', () => {
  it('requires two UUIDs and preserves their case', () => {
    const params = {
      channelId: '00000000-0000-7000-8000-000000000001',
      messageId: '019a8f00-0000-7000-8000-000000000004',
    };
    expect(ChannelMessageParams.parse(params)).toEqual(params);
    expect(ChannelMessageParams.safeParse({ ...params, messageId: 'not-a-uuid' }).success).toBe(
      false,
    );
    expect(ChannelMessageParams.safeParse({ channelId: params.channelId }).success).toBe(false);
  });
});

describe('UpdateMessageBody', () => {
  it('requires a non-empty body within the limit and a positive integer version', () => {
    expect(UpdateMessageBody.safeParse({ body: 'edited', version: 1 }).success).toBe(true);
    expect(UpdateMessageBody.safeParse({ body: '', version: 1 }).success).toBe(false);
    expect(UpdateMessageBody.safeParse({ body: 'x'.repeat(4001), version: 1 }).success).toBe(false);
    expect(UpdateMessageBody.safeParse({ body: 'edited', version: '1' }).success).toBe(false);
    expect(UpdateMessageBody.safeParse({ body: 'edited', version: 0 }).success).toBe(false);
    expect(UpdateMessageBody.safeParse({ body: 'edited' }).success).toBe(false);
  });
});

describe('ClientMsgId', () => {
  it('accepts a UUIDv7', () => {
    expect(ClientMsgId.safeParse('019a8f00-0000-7000-8000-000000000004').success).toBe(true);
  });

  it('lowercases the key, as Postgres returns it', () => {
    expect(ClientMsgId.parse('019A8F00-0000-7000-8000-00000000000A')).toBe(
      '019a8f00-0000-7000-8000-00000000000a',
    );
  });

  it.each(['550e8400-e29b-41d4-a716-446655440000', 'not-a-uuid', ''])('rejects %j', (value) => {
    expect(ClientMsgId.safeParse(value).success).toBe(false);
  });
});

describe('CreateMessageBody', () => {
  it('requires clientMsgId', () => {
    expect(CreateMessageBody.safeParse({ body: 'hi' }).success).toBe(false);
    expect(
      CreateMessageBody.safeParse({
        clientMsgId: '019a8f00-0000-7000-8000-000000000004',
        body: 'hi',
      }).success,
    ).toBe(true);
  });
});

describe('aroundSplit', () => {
  it.each([
    [100, 50, 50],
    [51, 25, 26],
    [1, 0, 1],
  ])('splits %i into %i before and %i from the seq on', (limit, before, after) => {
    expect(aroundSplit(limit)).toEqual({ before, after });
  });
});

describe('GetMessagesQuery', () => {
  it('defaults limit to 100 and leaves afterSeq out', () => {
    expect(GetMessagesQuery.parse({})).toEqual({ limit: 100 });
  });

  it.each(['0', '41', '9223372036854775807'])('accepts afterSeq %s, kept as a string', (value) => {
    expect(GetMessagesQuery.parse({ afterSeq: value }).afterSeq).toBe(value);
  });

  it.each(['abc', '1e2', ' 7', '-1', '01', '', '9223372036854775808', '1'.repeat(40)])(
    'rejects afterSeq %j',
    (value) => {
      expect(GetMessagesQuery.safeParse({ afterSeq: value }).success).toBe(false);
    },
  );

  it.each(['1', '41', '9223372036854775807'])('accepts beforeSeq %s, kept as a string', (value) => {
    expect(GetMessagesQuery.parse({ beforeSeq: value }).beforeSeq).toBe(value);
  });

  it.each(['0', 'abc', '1e2', ' 7', '-1', '01', '', '9223372036854775808', '1'.repeat(40)])(
    'rejects beforeSeq %j',
    (value) => {
      expect(GetMessagesQuery.safeParse({ beforeSeq: value }).success).toBe(false);
    },
  );

  it('accepts a positive aroundSeq (UL-233)', () => {
    expect(GetMessagesQuery.parse({ aroundSeq: '42' }).aroundSeq).toBe('42');
  });

  it.each(['0', '-1', '1.5', 'abc', '9223372036854775808'])('rejects aroundSeq %j', (value) => {
    expect(GetMessagesQuery.safeParse({ aroundSeq: value }).success).toBe(false);
  });

  it.each([
    { afterSeq: '10', aroundSeq: '20' },
    { beforeSeq: '10', aroundSeq: '20' },
    { afterSeq: '1', beforeSeq: '10', aroundSeq: '5' },
  ])('rejects aroundSeq together with another cursor: %j', (query) => {
    expect(GetMessagesQuery.safeParse(query).success).toBe(false);
  });

  describe('aroundMessageId (UL-861)', () => {
    const id = '019a8f00-0000-7000-8000-000000000001';

    it('accepts a message id alone and with a limit', () => {
      expect(GetMessagesQuery.parse({ aroundMessageId: id, limit: '50' })).toEqual({
        aroundMessageId: id,
        limit: 50,
      });
    });

    it.each(['', '42', 'not-a-uuid', `${id}0`])('rejects %j', (value) => {
      expect(GetMessagesQuery.safeParse({ aroundMessageId: value }).success).toBe(false);
    });

    it.each([{ afterSeq: '0' }, { beforeSeq: '10' }, { aroundSeq: '5' }])(
      'rejects it together with %j',
      (cursor) => {
        expect(GetMessagesQuery.safeParse({ aroundMessageId: id, ...cursor }).success).toBe(false);
      },
    );
  });

  it('rejects afterSeq and beforeSeq together', () => {
    expect(GetMessagesQuery.safeParse({ afterSeq: '10', beforeSeq: '20' }).success).toBe(false);
  });

  it.each([
    ['1', 1],
    ['100', 100],
  ])('accepts limit %s as %d', (value, expected) => {
    expect(GetMessagesQuery.parse({ limit: value }).limit).toBe(expected);
  });

  it.each(['0', '101', '1e2', '-5', '5.5', 'all', ''])('rejects limit %j', (value) => {
    expect(GetMessagesQuery.safeParse({ limit: value }).success).toBe(false);
  });

  it('drops unknown keys', () => {
    expect(GetMessagesQuery.parse({ limit: '5', _: '123' })).toEqual({ limit: 5 });
  });
});
