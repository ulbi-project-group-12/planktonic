import { describe, expect, it } from 'vitest';
import { VoiceTokenResponseSchema, voiceRoomName } from './voice.js';

const CHANNEL_ID = '0193A4F2-7C1D-7B3E-8F00-123456789ABC';

describe('voiceRoomName', () => {
  it('is <env>:ch_ and the channel id in lowercase', () => {
    expect(voiceRoomName('prod', CHANNEL_ID)).toBe('prod:ch_0193a4f2-7c1d-7b3e-8f00-123456789abc');
  });

  it('gives each environment its own room for the same channel', () => {
    expect(voiceRoomName('staging', CHANNEL_ID)).not.toBe(voiceRoomName('prod', CHANNEL_ID));
  });

  it.each(['', 'Prod', 'prod:', 'pr od', '1prod', 'a'.repeat(33)])(
    'refuses the environment prefix %j',
    (environment) => {
      expect(() => voiceRoomName(environment, CHANNEL_ID)).toThrow();
    },
  );
});

describe('VoiceTokenResponseSchema', () => {
  const valid = {
    token: 'header.payload.signature',
    url: 'wss://voice.example.com',
    room: voiceRoomName('prod', CHANNEL_ID),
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
    ['a room without the environment prefix', { room: 'ch_0193a4f2-7c1d-7b3e-8f00-123456789abc' }],
    ['a room outside the channel rooms', { room: 'prod:other' }],
    ['an empty token', { token: '' }],
    ['a date without time', { expiresAt: '2026-12-10' }],
  ])('rejects %s', (_case, patch) => {
    expect(VoiceTokenResponseSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
  });
});
