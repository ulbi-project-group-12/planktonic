import { describe, expect, it } from 'vitest';
import {
  CHANNEL_DESCRIPTION_MAX_LENGTH,
  CHANNEL_NAME_MAX_LENGTH,
  ChannelDescriptionSchema,
  ChannelId,
  ChannelIdParamsSchema,
  ChannelNameConflictResponseSchema,
  ChannelNameSchema,
  ChannelResponseSchema,
  ChannelDetailsResponseSchema,
  CreateChannelRequestSchema,
  CreateGroupConversationRequestSchema,
  GroupConversationKeyUsedResponseSchema,
  GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS,
  ListChannelInvitesResponseSchema,
  ListDirectMessagesResponseSchema,
  OpenDirectMessageRequestSchema,
  OpenDirectMessageResponseSchema,
  UpdateChannelRequestSchema,
} from './channel.js';

const NUL = String.fromCharCode(0);

describe('ChannelId', () => {
  it('accepts a uuid', () => {
    expect(ChannelId.safeParse('0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f').success).toBe(true);
  });

  it.each([
    ['number', '123'],
    ['empty', ''],
    ['not a uuid', 'general'],
  ])('rejects %s', (_, id) => {
    expect(ChannelId.safeParse(id).success).toBe(false);
  });
});

describe('ChannelNameSchema', () => {
  it('trims and accepts a non-empty name', () => {
    expect(ChannelNameSchema.parse('  Общий  ')).toBe('Общий');
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['too long', 'x'.repeat(CHANNEL_NAME_MAX_LENGTH + 1)],
    ['contains NUL', `text${NUL}`],
  ])('rejects %s', (_, name) => {
    expect(ChannelNameSchema.safeParse(name).success).toBe(false);
  });
});

describe('ChannelDescriptionSchema', () => {
  it('trims and defaults to an empty string', () => {
    expect(ChannelDescriptionSchema.parse('  ')).toBe('');
  });

  it('rejects a description above the limit or with NUL', () => {
    expect(
      ChannelDescriptionSchema.safeParse('x'.repeat(CHANNEL_DESCRIPTION_MAX_LENGTH + 1)).success,
    ).toBe(false);
    expect(ChannelDescriptionSchema.safeParse(`text${NUL}`).success).toBe(false);
  });
});

describe('CreateChannelRequestSchema', () => {
  it('trims the name and defaults an omitted description to an empty string', () => {
    expect(CreateChannelRequestSchema.parse({ name: '  Общий  ' })).toEqual({
      name: 'Общий',
      description: '',
      type: 'PUBLIC',
    });
  });

  it.each([
    { name: ' ' },
    { name: 'x'.repeat(81) },
    { description: 'x'.repeat(CHANNEL_DESCRIPTION_MAX_LENGTH + 1) },
    { description: `text${NUL}` },
  ])('rejects invalid channel fields', (fields) => {
    expect(CreateChannelRequestSchema.safeParse({ name: 'Общий', ...fields }).success).toBe(false);
  });
});

describe('UpdateChannelRequestSchema', () => {
  it('accepts a name change', () => {
    expect(UpdateChannelRequestSchema.parse({ name: '  Новое  ' })).toEqual({ name: 'Новое' });
  });

  it('accepts a description change', () => {
    expect(UpdateChannelRequestSchema.parse({ description: '  Описание  ' })).toEqual({
      description: 'Описание',
    });
  });

  it('accepts archiving', () => {
    expect(UpdateChannelRequestSchema.parse({ archived: true })).toEqual({ archived: true });
  });

  it('accepts multiple fields', () => {
    expect(
      UpdateChannelRequestSchema.parse({ name: 'Новое', description: 'Описание', archived: true }),
    ).toEqual({
      name: 'Новое',
      description: 'Описание',
      archived: true,
    });
  });

  it.each([
    ['empty body', {}],
    ['archived: false', { archived: false }],
    ['unknown field', { name: 'Ok', extra: true }],
    ['empty name', { name: '   ' }],
    ['name too long', { name: 'x'.repeat(CHANNEL_NAME_MAX_LENGTH + 1) }],
    ['description with NUL', { description: `text${NUL}` }],
  ])('rejects %s', (_, body) => {
    expect(UpdateChannelRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe('ChannelIdParamsSchema', () => {
  it('accepts a workspace slug and a channel uuid', () => {
    expect(
      ChannelIdParamsSchema.safeParse({
        slug: 'my-team',
        channelId: '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f',
      }).success,
    ).toBe(true);
  });

  it('rejects a non-uuid channel id', () => {
    expect(ChannelIdParamsSchema.safeParse({ slug: 'my-team', channelId: 'general' }).success).toBe(
      false,
    );
  });
});

describe('ChannelResponseSchema', () => {
  it('requires an active channel to have null archivedAt', () => {
    const channel = {
      id: '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f',
      name: 'general',
      description: '',
      type: 'PUBLIC' as const,
      archivedAt: null,
    };
    expect(ChannelResponseSchema.parse(channel)).toEqual(channel);
  });

  it('requires an archived channel to have a valid ISO datetime', () => {
    const channel = {
      id: '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f',
      name: 'general',
      description: '',
      type: 'PUBLIC' as const,
      archivedAt: '2026-11-30T12:00:00.000Z',
    };
    expect(ChannelResponseSchema.parse(channel)).toEqual(channel);
  });
});

it('requires a name field issue for a channel name conflict', () => {
  const error = {
    statusCode: 409,
    code: 'channel.name_taken',
    message: 'Name taken',
    error: 'Conflict',
  };
  expect(
    ChannelNameConflictResponseSchema.safeParse({
      ...error,
      issues: [{ path: 'name', code: 'channel.name_taken', message: 'Taken' }],
    }).success,
  ).toBe(true);
  expect(
    ChannelNameConflictResponseSchema.safeParse({
      ...error,
      issues: [{ path: 'key', code: 'channel.name_taken', message: 'Taken' }],
    }).success,
  ).toBe(false);
});

describe('group conversation creation (UL-182)', () => {
  const borisId = '019a8f00-0000-7000-8000-000000000004';
  const veraId = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';

  it('accepts at least two distinct participant UUIDs', () => {
    const body = { userIds: [borisId, veraId] };
    expect(CreateGroupConversationRequestSchema.parse(body)).toEqual(body);
  });

  it('takes a request key, and its absence from older clients', () => {
    const request = { userIds: [borisId, veraId] };
    const clientRequestId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    expect(CreateGroupConversationRequestSchema.parse({ ...request, clientRequestId })).toEqual({
      ...request,
      clientRequestId,
    });
    expect(
      CreateGroupConversationRequestSchema.safeParse({ ...request, clientRequestId: null }).success,
    ).toBe(true);
    expect(
      CreateGroupConversationRequestSchema.safeParse({ ...request, clientRequestId: 'again' })
        .success,
    ).toBe(false);
  });

  it('names the earlier group in the refusal of a used key, or none', () => {
    const refusal = {
      statusCode: 409,
      code: 'channel.client_request_id_reused',
      message: 'Used',
      error: 'Conflict',
    };
    for (const channelId of [borisId, null]) {
      expect(
        GroupConversationKeyUsedResponseSchema.safeParse({ ...refusal, channelId }).success,
      ).toBe(true);
    }
    expect(GroupConversationKeyUsedResponseSchema.safeParse(refusal).success).toBe(false);
  });

  it.each([
    { userIds: [borisId] },
    { userIds: [borisId, borisId.toUpperCase()] },
    { userIds: [borisId, 'vera'] },
  ])('rejects invalid participant selection $userIds', (body) => {
    expect(CreateGroupConversationRequestSchema.safeParse(body).success).toBe(false);
  });

  it('caps the participants at GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS', () => {
    const ids = (count: number) =>
      Array.from(
        { length: count },
        (_, index) => `019a8f00-0000-7000-8000-${index.toString(16).padStart(12, '0')}`,
      );
    expect(
      CreateGroupConversationRequestSchema.safeParse({
        userIds: ids(GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS),
      }).success,
    ).toBe(true);
    expect(
      CreateGroupConversationRequestSchema.safeParse({
        userIds: ids(GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS + 1),
      }).success,
    ).toBe(false);
  });
});

describe('direct messages (UL-181)', () => {
  const channelId = '019a8f00-0000-7000-8000-000000000004';
  const peer = { userId: '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f', name: 'Maria', active: true };

  it('opens by the other member’s id only', () => {
    expect(OpenDirectMessageRequestSchema.safeParse({ userId: peer.userId }).success).toBe(true);
    expect(OpenDirectMessageRequestSchema.safeParse({ userId: 'maria' }).success).toBe(false);
    expect(OpenDirectMessageRequestSchema.safeParse({}).success).toBe(false);
  });

  it('answers with a uuidv7 channel id', () => {
    expect(OpenDirectMessageResponseSchema.parse({ channelId })).toEqual({ channelId });
    const uuidV4 = '0190f5a2-7c1e-4b3a-9f4d-2a6b8c1d0e5f';
    expect(OpenDirectMessageResponseSchema.safeParse({ channelId: uuidV4 }).success).toBe(false);
  });

  it('lists each conversation with the other participant', () => {
    const unread = { lastReadSeq: '0', unreadCount: 0, mentionCount: 0 };
    expect(ListDirectMessagesResponseSchema.parse([{ channelId, peer, ...unread }])).toEqual([
      { channelId, peer, ...unread },
    ]);
    expect(
      ListDirectMessagesResponseSchema.safeParse([{ channelId, peer: { name: 'Maria' } }]).success,
    ).toBe(false);
  });

  it('adds the peer to the details of a DM and leaves it out elsewhere', () => {
    const base = {
      id: channelId,
      name: '',
      description: '',
      archivedAt: null,
      canManageChannel: false,
      projectKey: null,
    };
    expect(
      ChannelDetailsResponseSchema.parse({ ...base, type: 'DM', directMessagePeer: peer }),
    ).toMatchObject({ directMessagePeer: peer });
    expect(
      ChannelDetailsResponseSchema.parse({ ...base, name: 'general', type: 'PUBLIC' }),
    ).not.toHaveProperty('directMessagePeer');
  });

  it('carries the project key of a project channel and null outside projects (UL-283)', () => {
    const base = {
      id: channelId,
      name: 'general',
      description: '',
      type: 'PUBLIC' as const,
      archivedAt: null,
      canManageChannel: false,
    };
    expect(ChannelDetailsResponseSchema.parse({ ...base, projectKey: 'WEB' })).toMatchObject({
      projectKey: 'WEB',
    });
    expect(ChannelDetailsResponseSchema.parse({ ...base, projectKey: null })).toMatchObject({
      projectKey: null,
    });
    expect(ChannelDetailsResponseSchema.safeParse(base).success).toBe(false);
  });
});

describe('ListChannelInvitesResponseSchema (UL-462)', () => {
  const invite = {
    id: '019a8f00-0000-7000-8000-000000000005',
    recipientId: '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f',
    recipientName: 'Maria',
    expiresAt: '2026-12-09T10:00:00.000Z',
  };

  it('lists pending invitations with the recipient’s name', () => {
    expect(ListChannelInvitesResponseSchema.parse([invite])).toEqual([invite]);
    expect(ListChannelInvitesResponseSchema.parse([])).toEqual([]);
  });

  it('requires the name, a uuidv7 id and an ISO expiry', () => {
    expect(
      ListChannelInvitesResponseSchema.safeParse([{ ...invite, recipientName: undefined }]).success,
    ).toBe(false);
    expect(
      ListChannelInvitesResponseSchema.safeParse([
        { ...invite, id: '0190f5a2-7c1e-4b3a-9f4d-2a6b8c1d0e5f' },
      ]).success,
    ).toBe(false);
    expect(
      ListChannelInvitesResponseSchema.safeParse([{ ...invite, expiresAt: 'tomorrow' }]).success,
    ).toBe(false);
  });
});
