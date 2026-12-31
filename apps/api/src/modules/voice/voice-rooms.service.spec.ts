import type { ConfigService } from '@nestjs/config';
import { RoomServiceClient, ServerError } from 'livekit-server-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import {
  isParticipantNotFound,
  type VoiceRoomClient,
  VoiceRoomsService,
  voiceRoomsFactory,
} from './voice-rooms.service.js';

const CHANNEL_ID = '0193A4F2-7C1D-7B3E-8F00-00000000000A';
const IDENTITY = 'v2:0193a4f2-0000-7000-8000-0000000000aa:3';

function fakeClient() {
  const removeParticipant = vi.fn<VoiceRoomClient['removeParticipant']>().mockResolvedValue();
  const getParticipant = vi.fn<VoiceRoomClient['getParticipant']>();
  const updateParticipant = vi.fn<VoiceRoomClient['updateParticipant']>().mockResolvedValue({});
  const client = { removeParticipant, getParticipant, updateParticipant };
  return { rooms: { client, roomPrefix: 'staging' }, ...client };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('VoiceRoomsService.removeParticipant (UL-767)', () => {
  it('removes the exact identity from the prefixed room with the given cutoff and throws nothing', async () => {
    const { rooms, removeParticipant } = fakeClient();
    const service = new VoiceRoomsService(rooms);
    const cutoff = 1_800_000_000n;

    await service.removeParticipant(CHANNEL_ID.toLowerCase(), IDENTITY, cutoff);

    expect(removeParticipant).toHaveBeenCalledExactlyOnceWith(
      `staging:ch_${CHANNEL_ID.toLowerCase()}`,
      IDENTITY,
      { revokeTokenTs: cutoff },
    );
  });

  it('treats LiveKit 404 not_found as already removed', async () => {
    const { rooms, removeParticipant } = fakeClient();
    removeParticipant.mockRejectedValue(
      new ServerError('not_found', 'participant not found', 404, 'not_found'),
    );

    await expect(
      new VoiceRoomsService(rooms).removeParticipant(CHANNEL_ID, IDENTITY, 100n),
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      'a 404 without not_found code (wrong URL or proxy)',
      new ServerError('unknown', 'Not Found', 404),
    ],
    ['a 404 with another code', new ServerError('gone', 'Gone', 404, 'gone')],
    ['a LiveKit 500', new ServerError('internal', 'boom', 500)],
    ['a network failure', new TypeError('fetch failed')],
  ])('throws on %s so the caller never acknowledges it', async (_case, failure) => {
    const { rooms, removeParticipant } = fakeClient();
    removeParticipant.mockRejectedValue(failure);

    await expect(
      new VoiceRoomsService(rooms).removeParticipant(CHANNEL_ID, IDENTITY, 100n),
    ).rejects.toBe(failure);
  });

  it('tells whether voice is on', () => {
    expect(new VoiceRoomsService(fakeClient().rooms).enabled).toBe(true);
    expect(new VoiceRoomsService(null).enabled).toBe(false);
  });

  it('throws when LiveKit is not configured (voice off) instead of pretending to succeed', async () => {
    await expect(
      new VoiceRoomsService(null).removeParticipant(CHANNEL_ID, IDENTITY, 100n),
    ).rejects.toThrow('LiveKit voice is not configured');
  });

  it('retries nothing in process (a single RPC attempt per call)', async () => {
    const { rooms, removeParticipant } = fakeClient();
    removeParticipant.mockRejectedValue(new TypeError('fetch failed'));

    await expect(
      new VoiceRoomsService(rooms).removeParticipant(CHANNEL_ID, IDENTITY, 100n),
    ).rejects.toThrow('fetch failed');
    expect(removeParticipant).toHaveBeenCalledOnce();
  });
});

describe('isParticipantNotFound', () => {
  it('classifies only ServerError 404 with code not_found', () => {
    expect(isParticipantNotFound(new ServerError('not_found', 'not found', 404, 'not_found'))).toBe(
      true,
    );
    expect(isParticipantNotFound(new ServerError('x', 'Not Found', 404))).toBe(false);
    expect(isParticipantNotFound(new Error('not found'))).toBe(false);
    expect(isParticipantNotFound({ status: 404, code: 'not_found' })).toBe(false);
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

  it('gives every LiveKit call one attempt and a time limit', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('no route'));
    const rooms = voiceRoomsFactory(
      config({
        LIVEKIT_URL: 'wss://voice.livekit.cloud',
        LIVEKIT_API_KEY: 'test-key',
        LIVEKIT_API_SECRET: 'test-only-livekit-secret-of-32-chars',
        LIVEKIT_ROOM_PREFIX: 'prod',
      }),
    );

    await expect(rooms?.client.removeParticipant('room', IDENTITY)).rejects.toThrow('no route');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(timeout).toHaveBeenCalledExactlyOnceWith(3_000);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(timeout.mock.results[0]?.value);
  });

  it('returns null without settings, so removals stay unacknowledged', () => {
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

describe('VoiceRoomsService: who is connected (UL-1098)', () => {
  const ROOM = `staging:ch_${CHANNEL_ID.toLowerCase()}`;

  it('finds the participant, answers null only for not_found, and throws on any other failure', async () => {
    const { rooms, getParticipant } = fakeClient();
    const service = new VoiceRoomsService(rooms);
    const found = { sid: 'PA_1', attributes: { generation: '2' }, permission: undefined };
    getParticipant.mockResolvedValueOnce(found);
    await expect(service.findParticipant(CHANNEL_ID, IDENTITY)).resolves.toBe(found);
    expect(getParticipant).toHaveBeenCalledExactlyOnceWith(ROOM, IDENTITY);

    getParticipant.mockRejectedValueOnce(new ServerError('nf', 'nf', 404, 'not_found'));
    await expect(service.findParticipant(CHANNEL_ID, IDENTITY)).resolves.toBeNull();
    getParticipant.mockRejectedValueOnce(new ServerError('unknown', 'Not Found', 404));
    await expect(service.findParticipant(CHANNEL_ID, IDENTITY)).rejects.toThrow();
  });

  it('refuses older tokens with an unchanged permission and changes nothing else', async () => {
    const { rooms, updateParticipant } = fakeClient();
    const permission = { canPublish: true } as never;
    await new VoiceRoomsService(rooms).revokeOlderTokens(CHANNEL_ID, IDENTITY, permission);
    expect(updateParticipant).toHaveBeenCalledExactlyOnceWith(ROOM, IDENTITY, { permission });
  });
});
