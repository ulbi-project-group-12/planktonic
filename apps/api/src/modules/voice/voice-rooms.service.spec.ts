import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { RoomServiceClient, ServerError } from 'livekit-server-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import {
  type VoiceRoomClient,
  VoiceRoomsService,
  voiceRoomClientFactory,
} from './voice-rooms.service.js';

const CHANNEL_A = '0193A4F2-7C1D-7B3E-8F00-00000000000A';
const CHANNEL_B = '0193a4f2-7c1d-7b3e-8f00-00000000000b';
const USER_ID = '0193A4F2-0000-7000-8000-0000000000AA';

function fakeClient() {
  const removeParticipant = vi.fn<VoiceRoomClient['removeParticipant']>().mockResolvedValue();
  return { client: { removeParticipant }, removeParticipant };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('VoiceRoomsService.removeFromRooms (UL-442)', () => {
  it('removes the user, by the identity of their join token, from the room of each channel', async () => {
    const { client, removeParticipant } = fakeClient();

    await new VoiceRoomsService(client).removeFromRooms([CHANNEL_A, CHANNEL_B], USER_ID);

    expect(removeParticipant.mock.calls).toEqual([
      [`ch_${CHANNEL_A.toLowerCase()}`, USER_ID.toLowerCase()],
      [`ch_${CHANNEL_B}`, USER_ID.toLowerCase()],
    ]);
  });

  it('does nothing when voice is off or there is no room to leave', async () => {
    const { client, removeParticipant } = fakeClient();

    await expect(
      new VoiceRoomsService(null).removeFromRooms([CHANNEL_A], USER_ID),
    ).resolves.toBeUndefined();
    await new VoiceRoomsService(client).removeFromRooms([], USER_ID);

    expect(removeParticipant).not.toHaveBeenCalled();
  });

  it('is quiet when the user is not in the room (LiveKit 404)', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { client, removeParticipant } = fakeClient();
    removeParticipant.mockRejectedValue(
      new ServerError('not_found', 'participant not found', 404, 'not_found'),
    );

    await expect(
      new VoiceRoomsService(client).removeFromRooms([CHANNEL_A], USER_ID),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('never throws when LiveKit fails, logs it and still tries the other rooms', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { client, removeParticipant } = fakeClient();
    removeParticipant
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new ServerError('internal', 'boom', 500));

    await expect(
      new VoiceRoomsService(client).removeFromRooms([CHANNEL_A, CHANNEL_B], USER_ID),
    ).resolves.toBeUndefined();

    expect(removeParticipant).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('voiceRoomClientFactory', () => {
  function config(
    env: Partial<Record<'LIVEKIT_URL' | 'LIVEKIT_API_KEY' | 'LIVEKIT_API_SECRET', string>>,
  ) {
    return { get: (name: keyof typeof env) => env[name] } as unknown as ConfigService<Env>;
  }

  it('builds a LiveKit room client when voice is configured', () => {
    const client = voiceRoomClientFactory(
      config({
        LIVEKIT_URL: 'wss://voice.example.com',
        LIVEKIT_API_KEY: 'test-key',
        LIVEKIT_API_SECRET: 'test-only-livekit-secret-of-32-chars',
      }),
    );
    expect(client).toBeInstanceOf(RoomServiceClient);
  });

  it('returns null without settings, so removals are skipped', () => {
    expect(voiceRoomClientFactory(config({}))).toBeNull();
    expect(
      voiceRoomClientFactory(
        config({ LIVEKIT_URL: ' ', LIVEKIT_API_KEY: ' ', LIVEKIT_API_SECRET: ' ' }),
      ),
    ).toBeNull();
  });
});
