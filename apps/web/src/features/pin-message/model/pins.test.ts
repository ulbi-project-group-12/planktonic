import { describe, expect, it } from 'vitest';
import type { PinResponse } from '@app/contracts';
import { withPin, withoutPin } from './pins';

function pin(messageId: string): PinResponse {
  return {
    channelId: '00000000-0000-7000-8000-000000000001',
    messageId,
    pinnedById: '00000000-0000-7000-8000-000000000002',
    pinnedAt: '2026-12-10T10:00:00.000Z',
    message: {
      id: messageId,
      seq: '1',
      channelId: '00000000-0000-7000-8000-000000000001',
      authorId: '00000000-0000-7000-8000-000000000002',
      clientMsgId: '019a8f00-0000-7000-8000-000000000004',
      body: 'hello',
      createdAt: '2026-12-10T09:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    },
  };
}

describe('withPin', () => {
  it('puts the new pin first', () => {
    expect(withPin({ pins: [pin('a')] }, pin('b')).pins.map((item) => item.messageId)).toEqual([
      'b',
      'a',
    ]);
  });

  it('never lists a message twice', () => {
    expect(
      withPin({ pins: [pin('a'), pin('b')] }, pin('b')).pins.map((item) => item.messageId),
    ).toEqual(['b', 'a']);
  });

  it('starts a list that was not loaded', () => {
    expect(withPin(undefined, pin('a')).pins).toHaveLength(1);
  });
});

describe('withoutPin', () => {
  it('drops the pin and keeps an unloaded list unloaded', () => {
    expect(
      withoutPin({ pins: [pin('a'), pin('b')] }, 'a')?.pins.map((item) => item.messageId),
    ).toEqual(['b']);
    expect(withoutPin(undefined, 'a')).toBeUndefined();
  });
});
