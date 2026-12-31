import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { VOICE_TOKEN_TTL_SECONDS, VoiceTokenResponseSchema } from '@app/contracts';
import { AccessToken, TokenVerifier } from 'livekit-server-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../core/access/access.service.js';
import type { Env } from '../../core/config/env.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { generationVoiceIdentity, legacyVoiceIdentity } from './voice-identity.js';
import type { VoiceAccessFacts } from './voice-revocation.repository.js';
import type { VoiceRevocationService } from './voice-revocation.service.js';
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
const SESSION_ID = '0193a4f2-0000-7000-8000-0000000000cc';
/** What the locked transaction reads: the access facts and the voice generation. */
type LockedFacts = VoiceAccessFacts & { generation: bigint };
const TX = {} as Prisma.TransactionClient;
const NOW = new Date('2026-12-10T12:00:00.000Z');

function facts(overrides: Partial<LockedFacts> = {}): LockedFacts {
  return {
    channel: {
      id: CHANNEL_ID.toLowerCase(),
      type: 'PRIVATE',
      workspaceId: WORKSPACE_ID,
      projectId: '0193a4f2-0000-7000-8000-0000000000bb',
      archivedAt: null,
    },
    workspaceRole: 'MEMBER',
    projectRole: 'MEMBER',
    channelRole: 'MEMBER',
    generation: 1n,
    ...overrides,
  };
}

function setup(
  options: {
    env?: Partial<Record<keyof typeof LIVEKIT, string>>;
    protocol?: 'legacy' | 'generation';
    facts?: LockedFacts | null;
    canRead?: boolean;
    /** Another session of the user holds the channel's voice state. */
    replaces?: boolean;
  } = {},
) {
  const env: Partial<Record<keyof typeof LIVEKIT, string>> = options.env ?? LIVEKIT;
  const locked = options.facts === undefined ? facts() : options.facts;
  const canReadChannelFacts = vi.fn(
    (input: Parameters<AccessService['canReadChannelFacts']>[0]) =>
      options.canRead ??
      AccessService.prototype.canReadChannelFacts.call({} as AccessService, input),
  );
  const access = { canReadChannelFacts };
  /** Stands for the voice state lock, which the repository takes between `check` and `sign`. */
  const lockState = vi.fn();
  const repository = {
    withTokenAccess: vi.fn(
      async (
        _slug: string,
        _channelId: string,
        _caller: { userId: string; sessionId: string },
        check: (input: VoiceAccessFacts) => void,
        endReplaced: (tx: Prisma.TransactionClient, channelId: string) => Promise<void>,
        sign: (input: VoiceAccessFacts, generation: bigint) => Promise<unknown>,
      ) => {
        if (locked === null) return null;
        check(locked);
        lockState();
        if (options.replaces) await endReplaced(TX, locked.channel.id);
        return sign(locked, locked.generation);
      },
    ),
  };
  const config = {
    get: vi.fn((name: string) =>
      name === 'VOICE_ACCESS_PROTOCOL' ? options.protocol : env[name as keyof typeof LIVEKIT],
    ),
  };
  const revocations = { record: vi.fn().mockResolvedValue(undefined) };
  const service = new VoiceService(
    access as unknown as AccessService,
    repository as unknown as VoiceRepository,
    config as unknown as ConfigService<Env>,
    revocations as unknown as VoiceRevocationService,
  );
  return { service, access, repository, revocations, lockState };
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

describe('VoiceService.issueToken (UL-441, UL-767)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('queues the end of the call of the session it replaces, without force (UL-1098)', async () => {
    const { service, revocations } = setup({ replaces: true });
    await service.issueToken('team', CHANNEL_ID, USER, SESSION_ID);
    expect(revocations.record).toHaveBeenCalledExactlyOnceWith(TX, {
      channelIds: [CHANNEL_ID.toLowerCase()],
      userId: USER.id,
    });
  });

  it('refuses a caller who cannot read the channel before the voice state is locked', async () => {
    const { service, access, lockState } = setup({ canRead: false });

    expect(await failure(service.issueToken('team', CHANNEL_ID, USER, SESSION_ID))).toEqual({
      status: 404,
      code: 'channel.not_found',
    });
    expect(access.canReadChannelFacts).toHaveBeenCalledOnce();
    // Queueing for that lock behind a running removal would keep the channel row locked.
    expect(lockState).not.toHaveBeenCalled();
  });

  it('applies the real ACL matrix to the locked membership facts (PUBLIC, PRIVATE, DM/GROUP)', async () => {
    // PUBLIC: project member, no channel_members row needed.
    const pub = setup({
      facts: facts({ channel: { ...facts().channel, type: 'PUBLIC' }, channelRole: null }),
    });
    await expect(
      pub.service.issueToken('team', CHANNEL_ID, USER, SESSION_ID),
    ).resolves.toBeDefined();

    // PRIVATE without channel membership (even a project member) → 404.
    const privMissing = setup({
      facts: facts({ channel: { ...facts().channel, type: 'PRIVATE' }, channelRole: null }),
    });
    expect(
      await failure(privMissing.service.issueToken('team', CHANNEL_ID, USER, SESSION_ID)),
    ).toMatchObject({
      status: 404,
    });

    // GROUP without workspace membership → 404 even with a channel_members row.
    const groupNoWs = setup({
      facts: facts({
        channel: {
          id: CHANNEL_ID.toLowerCase(),
          type: 'GROUP',
          workspaceId: WORKSPACE_ID,
          projectId: null,
          archivedAt: null,
        },
        workspaceRole: null,
        projectRole: null,
        channelRole: 'MEMBER',
      }),
    });
    expect(
      await failure(groupNoWs.service.issueToken('team', CHANNEL_ID, USER, SESSION_ID)),
    ).toMatchObject({
      status: 404,
    });

    // DM with workspace membership and channel membership → allowed.
    const dmOk = setup({
      facts: facts({
        channel: {
          id: CHANNEL_ID.toLowerCase(),
          type: 'DM',
          workspaceId: WORKSPACE_ID,
          projectId: null,
          archivedAt: null,
        },
        projectRole: null,
        channelRole: 'MEMBER',
      }),
    });
    await expect(
      dmOk.service.issueToken('team', CHANNEL_ID, USER, SESSION_ID),
    ).resolves.toBeDefined();
  });

  it('answers 404 when no channel of this slug exists (null from withTokenAccess)', async () => {
    const { service, access } = setup({ facts: null });
    expect(await failure(service.issueToken('other', CHANNEL_ID, USER, SESSION_ID))).toEqual({
      status: 404,
      code: 'channel.not_found',
    });
    expect(access.canReadChannelFacts).not.toHaveBeenCalled();
  });

  it('refuses an archived channel with 403', async () => {
    const { service } = setup({
      facts: facts({ channel: { ...facts().channel, archivedAt: new Date('2026-12-01') } }),
    });
    expect(await failure(service.issueToken('team', CHANNEL_ID, USER, SESSION_ID))).toEqual({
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
    expect(await failure(service.issueToken('team', CHANNEL_ID, USER, SESSION_ID))).toEqual({
      status: 503,
      code: 'voice.unavailable',
    });
  });

  it('does not reveal that voice is off to someone who cannot read the channel', async () => {
    const { service } = setup({ env: {}, canRead: false });
    expect((await failure(service.issueToken('team', CHANNEL_ID, USER, SESSION_ID))).status).toBe(
      404,
    );
  });

  it('issues a legacy 10-minute bare-identity token by default, signed before locks release', async () => {
    const { service, repository } = setup();
    let insideTransaction = false;
    const originalToJwt = AccessToken.prototype.toJwt;
    vi.spyOn(AccessToken.prototype, 'toJwt').mockImplementation(function (this: AccessToken) {
      expect(insideTransaction).toBe(true);
      return originalToJwt.call(this);
    });
    vi.mocked(repository.withTokenAccess).mockImplementationOnce(
      async (_slug, _channelId, _caller, check, _endReplaced, sign) => {
        insideTransaction = true;
        try {
          check(facts());
          return await sign(facts(), 1n);
        } finally {
          insideTransaction = false;
        }
      },
    );

    const response = VoiceTokenResponseSchema.parse(
      await service.issueToken('team', CHANNEL_ID, USER, SESSION_ID),
    );
    expect(repository.withTokenAccess).toHaveBeenCalledExactlyOnceWith(
      'team',
      CHANNEL_ID,
      { userId: USER.id, sessionId: SESSION_ID },
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
    );
    const room = `staging:ch_${CHANNEL_ID.toLowerCase()}`;
    expect(response).toMatchObject({ url: LIVEKIT.LIVEKIT_URL, room });

    const verifier = new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, LIVEKIT.LIVEKIT_API_SECRET);
    const claims = await verifier.verify(response.token);

    const issuedAt = Math.floor(NOW.getTime() / 1000);
    expect(claims.iss).toBe(LIVEKIT.LIVEKIT_API_KEY);
    expect(claims.nbf).toBe(issuedAt);
    expect(claims.exp).toBe(issuedAt + VOICE_TOKEN_TTL_SECONDS);
    expect(VOICE_TOKEN_TTL_SECONDS).toBe(600);
    expect(response.expiresAt).toBe(new Date((issuedAt + 600) * 1000).toISOString());

    expect(claims.sub).toBe(USER.id);
    expect(claims.name).toBe(USER.name);
    // All that tells one session of a person from another (UL-1098): everyone in the room can read it.
    expect(claims.attributes).toEqual({ generation: '1' });
    expect(claims.metadata).toBeUndefined();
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

  it('issues generation identity in `generation` protocol and keeps it stable within one grant', async () => {
    const verifier = new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, LIVEKIT.LIVEKIT_API_SECRET);
    const first = await setup({
      protocol: 'generation',
      facts: facts({ generation: 7n }),
    }).service.issueToken('team', CHANNEL_ID, { ...USER, id: USER.id.toUpperCase() }, SESSION_ID);
    const second = await setup({
      protocol: 'generation',
      facts: facts({ generation: 7n }),
    }).service.issueToken('team', CHANNEL_ID, USER, SESSION_ID);

    expect((await verifier.verify(first.token)).sub).toBe(`v2:${USER.id}:7`);
    expect((await verifier.verify(second.token)).sub).toBe(`v2:${USER.id}:7`);
  });

  it('gives each channel its own room and includes generation identity for re-added members', async () => {
    const verifier = new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, LIVEKIT.LIVEKIT_API_SECRET);
    const first = await setup({
      protocol: 'generation',
      facts: facts({ generation: 3n }),
    }).service.issueToken('team', CHANNEL_ID, USER, SESSION_ID);
    const second = await setup({
      protocol: 'generation',
      facts: facts({ generation: 4n, channel: { ...facts().channel, id: OTHER_CHANNEL_ID } }),
    }).service.issueToken('team', OTHER_CHANNEL_ID, USER, SESSION_ID);

    const firstClaims = await verifier.verify(first.token);
    const secondClaims = await verifier.verify(second.token);
    expect(firstClaims.sub).toBe(`v2:${USER.id}:3`);
    expect(secondClaims.sub).toBe(`v2:${USER.id}:4`);
    expect(firstClaims.video?.room).toBe(`staging:ch_${CHANNEL_ID.toLowerCase()}`);
    expect(secondClaims.video?.room).toBe(`staging:ch_${OTHER_CHANNEL_ID}`);
  });

  it('uses the configured environment prefix and rejects a wrong signing secret', async () => {
    const staging = await setup().service.issueToken('team', CHANNEL_ID, USER, SESSION_ID);
    const prod = await setup({
      env: { ...LIVEKIT, LIVEKIT_ROOM_PREFIX: 'prod' },
    }).service.issueToken('team', CHANNEL_ID, USER, SESSION_ID);

    const verifier = new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, LIVEKIT.LIVEKIT_API_SECRET);
    expect((await verifier.verify(staging.token)).video?.room).toBe(
      `staging:ch_${CHANNEL_ID.toLowerCase()}`,
    );
    expect((await verifier.verify(prod.token)).video?.room).toBe(
      `prod:ch_${CHANNEL_ID.toLowerCase()}`,
    );
    await expect(
      new TokenVerifier(LIVEKIT.LIVEKIT_API_KEY, 'another-livekit-secret-of-32-chars!!').verify(
        staging.token,
      ),
    ).rejects.toThrow();
  });
});

describe('voice identity helpers (UL-767)', () => {
  it('builds legacy bare lowercase identity and generation v2 identity with decimal BigInt', () => {
    const upper = '0193A4F2-0000-7000-8000-0000000000AA';
    expect(legacyVoiceIdentity(upper)).toBe(USER.id);
    expect(generationVoiceIdentity(upper, 1n)).toBe(`v2:${USER.id}:1`);
    expect(generationVoiceIdentity(USER.id, 9007199254740993n)).toBe(
      `v2:${USER.id}:9007199254740993`,
    );
  });
});
