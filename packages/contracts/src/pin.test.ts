import { describe, expect, it } from 'vitest';
import { GetPinsResponse, PinResponse } from './pin.js';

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

const pin = {
  channelId: message.channelId,
  messageId: message.id,
  pinnedById: message.authorId,
  pinnedAt: '2026-11-16T11:00:00.000Z',
  message,
};

describe('PinResponse', () => {
  it('accepts a pin with its message', () => {
    expect(PinResponse.safeParse(pin).success).toBe(true);
  });

  it('requires an ISO pinnedAt and the full message', () => {
    expect(PinResponse.safeParse({ ...pin, pinnedAt: 'yesterday' }).success).toBe(false);
    expect(PinResponse.safeParse({ ...pin, message: { id: message.id } }).success).toBe(false);
  });
});

describe('GetPinsResponse', () => {
  it('wraps the list', () => {
    expect(GetPinsResponse.safeParse({ pins: [pin] }).success).toBe(true);
    expect(GetPinsResponse.safeParse({ pins: [] }).success).toBe(true);
    expect(GetPinsResponse.safeParse([pin]).success).toBe(false);
  });
});
