import { describe, expect, it } from 'vitest';
import {
  CreateScheduledMessageBody,
  ScheduledMessageResponse,
  UpdateScheduledMessageBody,
} from './scheduled-message.js';

const KEY = '019a8f00-0000-7000-8000-000000000004';

describe('CreateScheduledMessageBody', () => {
  it('takes a key, a body and an instant with its offset', () => {
    expect(
      CreateScheduledMessageBody.parse({
        clientMsgId: KEY.toUpperCase(),
        body: 'good morning',
        sendAt: '2026-12-11T09:00:00+03:00',
      }),
    ).toEqual({ clientMsgId: KEY, body: 'good morning', sendAt: '2026-12-11T09:00:00+03:00' });
  });

  it.each([{ sendAt: 'tomorrow' }, { sendAt: '2026-12-11T09:00:00' }, { body: '' }])(
    'rejects %j',
    (change) => {
      const input = { clientMsgId: KEY, body: 'x', sendAt: '2026-12-11T06:00:00Z', ...change };
      expect(CreateScheduledMessageBody.safeParse(input).success).toBe(false);
    },
  );
});

describe('UpdateScheduledMessageBody', () => {
  it('needs a new text or a new time', () => {
    expect(UpdateScheduledMessageBody.safeParse({ body: 'x' }).success).toBe(true);
    expect(UpdateScheduledMessageBody.safeParse({ sendAt: '2026-12-11T06:00:00Z' }).success).toBe(
      true,
    );
    expect(UpdateScheduledMessageBody.safeParse({}).success).toBe(false);
  });
});

describe('ScheduledMessageResponse', () => {
  it('carries a failure code from the catalogue', () => {
    const base = {
      id: '019a8f00-0000-7000-8000-0000000000aa',
      channelId: '00000000-0000-7000-8000-000000000001',
      clientMsgId: KEY,
      body: 'x',
      sendAt: '2026-12-11T06:00:00.000Z',
      status: 'failed',
      createdAt: '2026-12-10T18:00:00.000Z',
    };
    expect(
      ScheduledMessageResponse.safeParse({ ...base, failureCode: 'message.send_forbidden' })
        .success,
    ).toBe(true);
    expect(ScheduledMessageResponse.safeParse({ ...base, failureCode: 'nope' }).success).toBe(
      false,
    );
  });
});
