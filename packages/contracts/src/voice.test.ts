import { describe, expect, it } from 'vitest';
import { VoiceTokenResponseSchema, voiceRoomName } from './voice.js';

const CHANNEL_ID = '0193A4F2-7C1D-7B3E-8F00-123456789ABC';

describe('voiceRoomName', () => {
  it('is ch_ and the channel id in lowercase', () => {
    expect(voiceRoomName(CHANNEL_ID)).toBe('ch_0193a4f2-7c1d-7b3e-8f00-123456789abc');
  });
});

describe('VoiceTokenResponseSchema', () => {
  const valid = {
    token: 'header.payload.signature',
    url: 'wss://voice.example.com',
    room: voiceRoomName(CHANNEL_ID),
    expiresAt: '2026-12-10T12:10:00.000Z',
  };

  it('accepts a token response', () => {
    expect(VoiceTokenResponseSchema.parse(valid)).toEqual(valid);
  });

  it('accepts a local ws:// server', () => {
    expect(
      VoiceTokenResponseSchema.safeParse({ ...valid, url: 'ws://localhost:7880' }).success,
    ).toBe(true);
  });

  it.each([
    ['an http server', { url: 'https://voice.example.com' }],
    ['a room outside the channel rooms', { room: 'other' }],
    ['an empty token', { token: '' }],
    ['a date without time', { expiresAt: '2026-12-10' }],
  ])('rejects %s', (_case, patch) => {
    expect(VoiceTokenResponseSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
  });
});
