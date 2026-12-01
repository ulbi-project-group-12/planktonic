import { describe, expect, it } from 'vitest';
import {
  CHANNEL_DESCRIPTION_MAX_LENGTH,
  ChannelId,
  ChannelIdParamsSchema,
  ChannelNameConflictResponseSchema,
  CreateChannelRequestSchema,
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
