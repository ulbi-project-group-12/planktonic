import type { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import { VOICE_TOKEN_TTL_SECONDS, VoiceTokenResponseSchema } from '@app/contracts';
import { TokenVerifier } from 'livekit-server-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { Env } from '../../core/config/env.js';
import type { VoiceRepository } from './voice.repository.js';
import { VoiceService } from './voice.service.js';

// Test-only dummy credentials: LiveKit secrets are at least 32 characters.
const LIVEKIT = {
  LIVEKIT_URL: 'wss://voice.example.com',
  LIVEKIT_API_KEY: 'test-key',
  LIVEKIT_API_SECRET: 'test-only-livekit-secret-of-32-chars',
  LIVEKIT_ROOM_PREFIX: 'staging',
} as const;

const WORKSPACE_ID = '0193a4f2-0000-7000-8000-000000000001';
const CHANNEL_ID = '0193A4F2-7C1D-7B3E-8F00-123456789ABC';
const OTHER_CHANNEL_ID = '0193a4f2-7c1d-7b3e-8f00-999999999999';
const USER = { id: '0193a4f2-0000-7000-8000-0000000000aa', name: 'Ada Lovelace' };
const NOW = new Date('2026-12-10T12:00:00.000Z');

function channel(overrides: { archivedAt?: Date | null; workspaceId?: string } = {}) {
  return {
    id: CHANNEL_ID.toLowerCase(),
    type: 'PRIVATE' as const,
    workspaceId: WORKSPACE_ID,
    projectId: '0193a4f2-0000-7000-8000-0000000000bb',
    name: 'secret',
    description: null,
    archivedAt: null,
    ...overrides,
  };
}

function setup(options: { env?: Partial<Record<keyof typeof LIVEKIT, string>> } = {}) {
  const env: Partial<Record<keyof typeof LIVEKIT, string>> = options.env ?? LIVEKIT;
  const access = { assertCanRead: vi.fn().mockResolvedValue(channel()) };
  const repository = { findWorkspaceIdBySlug: vi.fn().mockResolvedValue(WORKSPACE_ID) };
  const config = { get: vi.fn((name: keyof typeof LIVEKIT) => env[name]) };
  const service = new VoiceService(
    access as unknown as AccessService,
    repository as unknown as VoiceRepository,
    config as unknown as ConfigService<Env>,
  );
  return { service, access, repository };
}

/** The status and code of what `promise` rejects with. */
async function failure(promise: Promise<unknown>): Promise<{ status: number; code: unknown }> {
  const error: unknown = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (reason: unknown) => reason,
  );
  if (!(error instanceof HttpException)) throw error;
  return { status: error.getStatus(), code: (error.getResponse() as { code?: unknown }).code };
}

describe('VoiceService.issueToken (UL-441)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('checks channel read access before anything else, with the same rule as reading', async () => {
    const { service, access } = setup();
    access.assertCanRead.mockRejectedValue(apiError(404, 'channel.not_found'));

    expect(await failure(service.issueToken('team', CHANNEL_ID, USER))).toEqual({
      status: 404,
      code: 'channel.not_found',
    });
    expect(access.assertCanRead).toHaveBeenCalledWith(USER, CHANNEL_ID);
  });

  it('answers 404 for a channel of another workspace than the slug', async () => {
    const { service, repository } = setup();
    repository.findWorkspaceIdBySlug.mockResolvedValue('0193a4f2-0000-7000-8000-00000000ffff');

    expect(await failure(service.issueToken('other', CHANNEL_ID, USER))).toEqual({
      status: 404,
      code: 'channel.not_found',
    });
  });

  it('refuses an archived channel with 403', async () => {
    const { service, access } = setup();
    access.assertCanRead.mockResolvedValue(channel({ archivedAt: new Date('2026-12-01') }));

    expect(await failure(service.issueToken('team', CHANNEL_ID, USER))).toEqual({
      status: 403,
      code: 'voice.channel_archived',
    });
  });

  it.each([
    ['nothing is configured', {}],
    [
      'the values are blank',
      { LIVEKIT_URL: ' ', LIVEKIT_API_KEY: ' ', LIVEKIT_API_SECRET: ' ', LIVEKIT_ROOM_PREFIX: ' ' },
    ],
    [
      'the room prefix is missing',
      {
        LIVEKIT_URL: LIVEKIT.LIVEKIT_URL,
        LIVEKIT_API_KEY: LIVEKIT.LIVEKIT_API_KEY,
        LIVEKIT_API_SECRET: LIVEKIT.LIVEKIT_API_SECRET,
      },
    ],
  ])('answers 503 when %s', async (_case, env) => {
    const { service } = setup({ env });

    expect(await failure(service.issueToken('team', CHANNEL_ID, USER))).toEqual({
      status: 503,
      code: 'voice.unavailable',
    });
  });

  it('checks read access after its other reads, right before signing', async () => {
    const { service, access, repository } = setup();

    await service.issueToken('team', CHANNEL_ID, USER);

    const [slugLookup] = repository.findWorkspaceIdBySlug.mock.invocationCallOrder;
    const [accessCheck] = access.assertCanRead.mock.invocationCallOrder;
    expect(accessCheck).toBeGreaterThan(slugLookup ?? Infinity);
  });

  it('does not reveal that voice is off to someone who cannot read the channel', async () => {
    const { service, access } = setup({ env: {} });
    access.assertCanRead.mockRejectedValue(apiError(404, 'channel.not_found'));

    expect((await failure(service.issueToken('team', CHANNEL_ID, USER))).status).toBe(404);
  });

  it('issues a 10-minute token for <env>:ch_<channelId> only, with explicit grants', async () => {
    const { service } = setup();

    const response = VoiceTokenResponseSchema.parse(
      await service.issueToken('team', CHANNEL_ID, USER),
    );
    const room = `staging:ch_${CHANNEL_ID.toLowerCase()}`;
    expect(response).toMatchObject({ url: LIVEKIT.LIVEKIT_URL, room });

    // Verifies the signature with the configured pair, as the LiveKit server does.
    const claims = await new TokenVerifier(
      LIVEKIT.LIVEKIT_API_KEY,
      LIVEKIT.LIVEKIT_API_SECRET,
    ).verify(response.token);

    const issuedAt = Math.floor(NOW.getTime() / 1000);
    expect(claims.iss).toBe(LIVEKIT.LIVEKIT_API_KEY);
    expect(claims.nbf).toBe(issuedAt);
    expect(claims.exp).toBe(issuedAt + VOICE_TOKEN_TTL_SECONDS);
    expect(VOICE_TOKEN_TTL_SECONDS).toBe(600);
    expect(response.expiresAt).toBe(new Date((issuedAt + 600) * 1000).toISOString());

    expect(claims.sub).toBe(USER.id);
    expect(claims.name).toBe(USER.name);
    expect(claims.video).toEqual({
      room,
      roomJoin: true,
      roomCreate: false,
      roomList: false,
      roomRecord: false,
      roomAdmin: false,
      hidden: false,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
      canPublishSources: ['microphone', 'screen_share', 'screen_share_audio'],
    });
    expect(claims.video?.canPublishSources).not.toContain('camera');
  });

  it('gives each channel its own room: a token for one never names another', async () => {
    const { service, access } = setup();
    const first = await service.issueToken('team', CHANNEL_ID, USER);
    access.assertCanRead.mockResolvedValue({ ...channel(), id: OTHER_CHANNEL_ID });
    const second = await service.issueToken('team', OTHER_CHANNEL_ID, USER);

    const verifier = new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, LIVEKIT.LIVEKIT_API_SECRET);
    const firstRoom = (await verifier.verify(first.token)).video?.room;
    const secondRoom = (await verifier.verify(second.token)).video?.room;
    expect(firstRoom).toBe(`staging:ch_${CHANNEL_ID.toLowerCase()}`);
    expect(secondRoom).toBe(`staging:ch_${OTHER_CHANNEL_ID}`);
    expect(firstRoom).not.toBe(secondRoom);
  });

  it('puts the configured environment prefix into the room the token opens', async () => {
    const staging = await setup().service.issueToken('team', CHANNEL_ID, USER);
    const prod = await setup({
      env: { ...LIVEKIT, LIVEKIT_ROOM_PREFIX: 'prod' },
    }).service.issueToken('team', CHANNEL_ID, USER);

    const verifier = new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, LIVEKIT.LIVEKIT_API_SECRET);
    const stagingRoom = (await verifier.verify(staging.token)).video?.room;
    const prodRoom = (await verifier.verify(prod.token)).video?.room;
    expect(stagingRoom).toBe(`staging:ch_${CHANNEL_ID.toLowerCase()}`);
    expect(prodRoom).toBe(`prod:ch_${CHANNEL_ID.toLowerCase()}`);
    expect(prod.room).toBe(prodRoom);
    // The same channel on a shared LiveKit server: staging and prod never meet in one room.
    expect(stagingRoom).not.toBe(prodRoom);
  });

  it('signs with the configured secret: another secret does not verify the token', async () => {
    const { service } = setup();
    const { token } = await service.issueToken('team', CHANNEL_ID, USER);

    await expect(
      new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, 'another-livekit-secret-of-32-chars!!').verify(
        token,
      ),
    ).rejects.toThrow();
  });
});
