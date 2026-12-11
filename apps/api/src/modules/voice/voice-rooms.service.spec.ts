import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { RoomServiceClient, ServerError } from 'livekit-server-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import {
  type VoiceRoomClient,
  VoiceRoomsService,
  voiceRoomsFactory,
} from './voice-rooms.service.js';

const CHANNEL_A = '0193A4F2-7C1D-7B3E-8F00-00000000000A';
const CHANNEL_B = '0193a4f2-7c1d-7b3e-8f00-00000000000b';
const USER_ID = '0193A4F2-0000-7000-8000-0000000000AA';

function fakeClient() {
  const removeParticipant = vi.fn<VoiceRoomClient['removeParticipant']>().mockResolvedValue();
  return { rooms: { client: { removeParticipant }, roomPrefix: 'staging' }, removeParticipant };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('VoiceRoomsService.removeFromRooms (UL-442)', () => {
  it('removes the user, by the identity of their join token, from the prefixed room of each channel', async () => {
    const { rooms, removeParticipant } = fakeClient();

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
    try {
      await new VoiceRoomsService(rooms).removeFromRooms([CHANNEL_A, CHANNEL_B], USER_ID);
    } finally {
      vi.useRealTimers();
    }

    // Tokens issued before the kick (nbf earlier) stop opening the room: no rejoin with them.
    const revokeTokenTs = BigInt(Date.parse('2026-12-10T12:00:00.000Z') / 1000);
    expect(removeParticipant.mock.calls).toEqual([
      [`staging:ch_${CHANNEL_A.toLowerCase()}`, USER_ID.toLowerCase(), { revokeTokenTs }],
      [`staging:ch_${CHANNEL_B}`, USER_ID.toLowerCase(), { revokeTokenTs }],
    ]);
  });

  it('does nothing when voice is off or there is no room to leave', async () => {
    const { rooms, removeParticipant } = fakeClient();

    await expect(
      new VoiceRoomsService(null).removeFromRooms([CHANNEL_A], USER_ID),
    ).resolves.toBeUndefined();
    await new VoiceRoomsService(rooms).removeFromRooms([], USER_ID);

    expect(removeParticipant).not.toHaveBeenCalled();
  });

  it('is quiet when the user is not in the room (LiveKit 404)', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { rooms, removeParticipant } = fakeClient();
    removeParticipant.mockRejectedValue(
      new ServerError('not_found', 'participant not found', 404, 'not_found'),
    );

    await expect(
      new VoiceRoomsService(rooms).removeFromRooms([CHANNEL_A], USER_ID),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs a 404 that is not LiveKit saying the user is not in the room (a wrong URL)', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { rooms, removeParticipant } = fakeClient();
    removeParticipant.mockRejectedValue(new ServerError('unknown', 'Not Found', 404));

    await new VoiceRoomsService(rooms).removeFromRooms([CHANNEL_A], USER_ID);

    expect(warn).toHaveBeenCalledOnce();
  });

  it('never throws when LiveKit fails, logs it and still tries the other rooms', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { rooms, removeParticipant } = fakeClient();
    removeParticipant
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new ServerError('internal', 'boom', 500));

    await expect(
      new VoiceRoomsService(rooms).removeFromRooms([CHANNEL_A, CHANNEL_B], USER_ID),
    ).resolves.toBeUndefined();

    expect(removeParticipant).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('voiceRoomsFactory', () => {
  function config(
    env: Partial<
      Record<
        'LIVEKIT_URL' | 'LIVEKIT_API_KEY' | 'LIVEKIT_API_SECRET' | 'LIVEKIT_ROOM_PREFIX',
        string
      >
    >,
  ) {
    return { get: (name: keyof typeof env) => env[name] } as unknown as ConfigService<Env>;
  }

  it('builds a LiveKit room client with the room prefix when voice is configured', () => {
    const rooms = voiceRoomsFactory(
      config({
        LIVEKIT_URL: 'wss://voice.example.com',
        LIVEKIT_API_KEY: 'test-key',
        LIVEKIT_API_SECRET: 'test-only-livekit-secret-of-32-chars',
        LIVEKIT_ROOM_PREFIX: 'prod',
      }),
    );
    expect(rooms?.client).toBeInstanceOf(RoomServiceClient);
    expect(rooms?.roomPrefix).toBe('prod');
  });

  it('returns null without settings, so removals are skipped', () => {
    expect(voiceRoomsFactory(config({}))).toBeNull();
    expect(
      voiceRoomsFactory(
        config({
          LIVEKIT_URL: ' ',
          LIVEKIT_API_KEY: ' ',
          LIVEKIT_API_SECRET: ' ',
          LIVEKIT_ROOM_PREFIX: ' ',
        }),
      ),
    ).toBeNull();
  });
});
