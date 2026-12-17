import { CHANNEL_CHANGED_EVENT, ChannelChangedEvent } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import {
  encodeRelayDisconnectSession,
  encodeRelayMessage,
  parseRelayMessage,
} from './relay-message.js';

const USER = '01936b2e-0000-7000-8000-0000000000aa';
const payload = ChannelChangedEvent.parse({
  workspaceSlug: 'team',
  channelId: '01936b2e-0000-7000-8000-000000000001',
});

describe('relay messages', () => {
  it('round-trips a room event', () => {
    const raw = encodeRelayMessage({ room: `user:${USER}` }, CHANNEL_CHANGED_EVENT, payload);
    expect(parseRelayMessage(raw)).toEqual({
      ok: true,
      message: { v: 1, target: { room: `user:${USER}` }, event: CHANNEL_CHANGED_EVENT, payload },
    });
  });

  it('round-trips a session disconnect control message', () => {
    expect(parseRelayMessage(encodeRelayDisconnectSession(USER))).toEqual({
      ok: true,
      message: { v: 1, action: 'disconnect-session', sessionId: USER },
    });
  });

  it('round-trips a channel event', () => {
    const raw = encodeRelayMessage(
      { channelId: payload.channelId },
      CHANNEL_CHANGED_EVENT,
      payload,
    );
    const parsed = parseRelayMessage(raw);
    expect(parsed.ok && 'event' in parsed.message && parsed.message.target).toEqual({
      channelId: payload.channelId,
    });
  });

  it('round-trips a task readers event (UL-285), with and without a channel', () => {
    const project = '01936b2e-0000-7000-8000-0000000000bb';
    for (const target of [
      { projectId: project },
      { projectId: project, channelId: payload.channelId },
    ]) {
      const parsed = parseRelayMessage(encodeRelayMessage(target, CHANNEL_CHANGED_EVENT, payload));
      expect(parsed.ok && 'event' in parsed.message && parsed.message.target).toEqual(target);
    }
  });

  it('keeps only the payload fields of the contract', () => {
    const raw = JSON.stringify({
      v: 1,
      target: { room: `session:${USER}` },
      event: CHANNEL_CHANGED_EVENT,
      payload: { ...payload, extra: 'dropped' },
    });
    const parsed = parseRelayMessage(raw);
    expect(parsed.ok && 'event' in parsed.message && parsed.message.payload).toEqual(payload);
  });

  it.each([
    ['not JSON', '{'],
    ['not a relay envelope', JSON.stringify({ hello: 'world' })],
    [
      'not a relay envelope',
      JSON.stringify({
        v: 2,
        target: { room: `user:${USER}` },
        event: CHANNEL_CHANGED_EVENT,
        payload,
      }),
    ],
    [
      'not a relay envelope',
      JSON.stringify({ v: 1, target: { room: 'debug' }, event: CHANNEL_CHANGED_EVENT, payload }),
    ],
    [
      'not a relay envelope',
      JSON.stringify({
        v: 1,
        target: { room: `user:${USER.toUpperCase()}` },
        event: CHANNEL_CHANGED_EVENT,
        payload,
      }),
    ],
    [
      'not a relay envelope',
      JSON.stringify({
        v: 1,
        target: { room: `user:${USER}`, channelId: payload.channelId },
        event: CHANNEL_CHANGED_EVENT,
        payload,
      }),
    ],
    [
      'unknown event',
      JSON.stringify({ v: 1, target: { room: `user:${USER}` }, event: 'toString', payload }),
    ],
    [
      `invalid ${CHANNEL_CHANGED_EVENT} payload`,
      JSON.stringify({
        v: 1,
        target: { room: `user:${USER}` },
        event: CHANNEL_CHANGED_EVENT,
        payload: {},
      }),
    ],
  ])('drops a message that is %s', (reason, raw) => {
    expect(parseRelayMessage(raw)).toEqual({ ok: false, reason });
  });
});
