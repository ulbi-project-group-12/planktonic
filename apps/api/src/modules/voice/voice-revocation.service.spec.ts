import type { ConfigService } from '@nestjs/config';
import type { Prisma } from '../../generated/prisma/client.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { Env } from '../../core/config/env.js';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { VoiceRevocationRepository } from './voice-revocation.repository.js';
import {
  VOICE_WATCH_EXPIRED_MS,
  VOICE_WATCH_MAX_MS,
  VoiceRevocationService,
  type VoiceWatch,
} from './voice-revocation.service.js';
import type { VoiceRoomsService } from './voice-rooms.service.js';

const TX = { tx: true } as unknown as Prisma.TransactionClient;
const CHANNEL_A = '0193a4f2-7c1d-7b3e-8f00-00000000000a';
const CHANNEL_B = '0193a4f2-7c1d-7b3e-8f00-00000000000b';
const USER_ID = '0193a4f2-0000-7000-8000-0000000000aa';
const CUTOFF = 1_800_000_001n;

const REV_ID_1 = '0193a4f2-7c1d-7b3e-8f00-0000000000d1';
const REV_ID_2 = '0193a4f2-7c1d-7b3e-8f00-0000000000d2';
const OUTBOX_1 = '0193a4f2-7c1d-7b3e-8f00-0000000000e1';
const OUTBOX_2 = '0193a4f2-7c1d-7b3e-8f00-0000000000e2';

function row(
  overrides: Partial<{
    id: string;
    channelId: string;
    userId: string;
    generation: bigint;
    protocolVersion: number;
    jobId: string;
    completedAt: Date | null;
  }> = {},
) {
  return {
    id: REV_ID_1,
    channelId: CHANNEL_A,
    userId: USER_ID,
    generation: 2n,
    protocolVersion: 2,
    jobId: OUTBOX_1,
    createdAt: new Date('2026-12-25T10:00:00.000Z'),
    completedAt: null,
    ...overrides,
  };
}

function setup(
  options: {
    protocol?: 'legacy' | 'generation';
    voiceOff?: boolean;
    forcedUnderLock?: boolean;
    /** A session of the user has ended; another one that got a token here has not. */
    sessionEnded?: boolean;
    liveSession?: boolean;
  } = {},
) {
  const repository = {
    listStateChannelIds: vi.fn().mockResolvedValue([]),
    listSessionGenerations: vi.fn().mockResolvedValue([]),
    isGenerationLive: vi.fn().mockResolvedValue(false),
    forcePending: vi.fn().mockResolvedValue(undefined),
    lockStatesForRecord: vi.fn().mockResolvedValue([]),
    listPendingRevocationGenerations: vi.fn().mockResolvedValue(new Map()),
    withLockedBareRevocation: vi.fn(),
    rotateGenerations: vi.fn().mockResolvedValue(undefined),
    mintIds: vi.fn((_tx: unknown, count: number) =>
      Promise.resolve(
        count === 2 ? [OUTBOX_1, REV_ID_1] : [OUTBOX_1, OUTBOX_2, REV_ID_1, REV_ID_2],
      ),
    ),
    insertRevocations: vi.fn().mockResolvedValue(undefined),
    findById: vi.fn(),
    findState: vi.fn(),
    freshRevokeCutoff: vi.fn().mockResolvedValue(CUTOFF),
    waitForBareCutoff: vi.fn().mockResolvedValue(undefined),
    markCompleted: vi.fn().mockResolvedValue(undefined),
  };
  // Mirror the repository wrapper contract: after run() succeeds it writes completed_at inside
  // the same lock-protected transaction; if run() throws, nothing is marked completed.
  repository.withLockedBareRevocation.mockImplementation(
    async (
      _channelId: string,
      _userId: string,
      revocationId: string,
      run: (tx: unknown, facts: unknown, cutoff: bigint, reason: unknown) => Promise<unknown>,
    ) => {
      const outcome = await run(
        TX,
        {
          channel: {
            id: CHANNEL_A,
            type: 'PRIVATE',
            workspaceId: '0193a4f2-0000-7000-8000-0000000000ff',
            projectId: null,
            archivedAt: null,
          },
          workspaceRole: null,
          projectRole: null,
          channelRole: null,
        },
        CUTOFF,
        {
          forced: options.forcedUnderLock ?? false,
          sessionEnded: options.sessionEnded ?? false,
          liveSession: options.liveSession ?? false,
        },
      );
      if (outcome === 'watching') return outcome;
      await repository.markCompleted(revocationId);
      return 'completed';
    },
  );
  const outbox = { addMany: vi.fn().mockResolvedValue(undefined) };
  const rooms = {
    enabled: options.voiceOff !== true,
    removeParticipant: vi.fn().mockResolvedValue(undefined),
    findParticipant: vi.fn().mockResolvedValue(null),
    revokeOlderTokens: vi.fn().mockResolvedValue(undefined),
  };
  const access = {
    assertCanRead: vi.fn(),
    canReadChannelFacts: vi.fn().mockReturnValue(false),
  };
  const config = {
    get: vi.fn((key: string) => (key === 'VOICE_ACCESS_PROTOCOL' ? options.protocol : undefined)),
  };
  const service = new VoiceRevocationService(
    repository as unknown as VoiceRevocationRepository,
    outbox as unknown as OutboxService,
    config as unknown as ConfigService<Env>,
    rooms as unknown as VoiceRoomsService,
    access as unknown as AccessService,
  );
  return { service, repository, outbox, rooms, access };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('VoiceRevocationService.record / rotate (UL-767)', () => {
  it('records one revocation per locked state with protocol 1 in legacy and jobId = outbox id', async () => {
    const { service, repository, outbox } = setup();
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 3n, sessionId: 'holder' },
      { channelId: CHANNEL_B, userId: USER_ID, generation: 1n, sessionId: null },
    ]);

    await service.record(TX, { channelIds: [CHANNEL_B, CHANNEL_A], userId: USER_ID.toUpperCase() });

    expect(repository.lockStatesForRecord).toHaveBeenCalledWith(
      TX,
      [CHANNEL_B, CHANNEL_A],
      USER_ID,
    );
    expect(outbox.addMany).toHaveBeenCalledExactlyOnceWith(TX, 'voice.access_revoke_requested', [
      { id: OUTBOX_1, payload: { revocationId: REV_ID_1 } },
      { id: OUTBOX_2, payload: { revocationId: REV_ID_2 } },
    ]);
    expect(repository.insertRevocations.mock.calls).toEqual([
      [
        TX,
        [
          {
            id: REV_ID_1,
            channelId: CHANNEL_A,
            userId: USER_ID,
            generation: 3n,
            protocolVersion: 1,
            jobId: OUTBOX_1,
            forced: false,
            sessionId: 'holder',
          },
          {
            id: REV_ID_2,
            channelId: CHANNEL_B,
            userId: USER_ID,
            generation: 1n,
            protocolVersion: 1,
            jobId: OUTBOX_2,
            forced: false,
            sessionId: null,
          },
        ],
      ],
    ]);
  });

  it('marks protocolVersion 2 when VOICE_ACCESS_PROTOCOL is generation', async () => {
    const { service, repository } = setup({ protocol: 'generation' });
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 1n },
    ]);

    await service.record(TX, { channelIds: [CHANNEL_A], userId: USER_ID });

    expect(repository.insertRevocations).toHaveBeenCalledWith(TX, [
      expect.objectContaining({ protocolVersion: 2 }),
    ]);
  });

  it('propagates an outbox error so the membership transaction rolls back', async () => {
    const { service, repository, outbox } = setup();
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 1n },
    ]);
    outbox.addMany.mockRejectedValue(new Error('outbox failed'));

    await expect(service.record(TX, { channelIds: [CHANNEL_A], userId: USER_ID })).rejects.toThrow(
      'outbox failed',
    );
    expect(repository.insertRevocations).not.toHaveBeenCalled();
  });

  it('deduplicates generations that already have a PENDING revocation and writes no outbox for them', async () => {
    const { service, repository, outbox } = setup();
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 3n },
      { channelId: CHANNEL_B, userId: USER_ID, generation: 1n },
    ]);
    repository.listPendingRevocationGenerations.mockResolvedValue(
      new Map([[`${CHANNEL_A}:3`, { id: REV_ID_2, watched: false }]]),
    );

    await service.record(TX, { channelIds: [CHANNEL_A, CHANNEL_B], userId: USER_ID });

    expect(repository.listPendingRevocationGenerations).toHaveBeenCalledWith(TX, USER_ID, [
      CHANNEL_A,
      CHANNEL_B,
    ]);
    expect(outbox.addMany).toHaveBeenCalledExactlyOnceWith(TX, 'voice.access_revoke_requested', [
      { id: OUTBOX_1, payload: { revocationId: REV_ID_1 } },
    ]);
    expect(repository.insertRevocations).toHaveBeenCalledExactlyOnceWith(TX, [
      expect.objectContaining({ channelId: CHANNEL_B, generation: 1n, jobId: OUTBOX_1 }),
    ]);
  });

  it('skips all inserts and outbox when every generation already has a PENDING revocation', async () => {
    const { service, repository, outbox } = setup();
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 3n },
    ]);
    repository.listPendingRevocationGenerations.mockResolvedValue(
      new Map([[`${CHANNEL_A}:3`, { id: REV_ID_2, watched: false }]]),
    );

    await service.record(TX, { channelIds: [CHANNEL_A], userId: USER_ID });
    expect(outbox.addMany).not.toHaveBeenCalled();
    expect(repository.insertRevocations).not.toHaveBeenCalled();
    expect(repository.mintIds).not.toHaveBeenCalled();
  });

  it('records nothing while voice is off, but still rotates so generations stay monotonic', async () => {
    const { service, repository, outbox } = setup({ voiceOff: true });
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 1n },
    ]);

    await service.record(TX, { channelIds: [CHANNEL_A], userId: USER_ID });
    expect(repository.lockStatesForRecord).not.toHaveBeenCalled();
    expect(repository.insertRevocations).not.toHaveBeenCalled();
    expect(outbox.addMany).not.toHaveBeenCalled();

    await service.rotate(TX, { channelIds: [CHANNEL_A], userId: USER_ID });
    expect(repository.rotateGenerations).toHaveBeenCalledExactlyOnceWith(TX, [CHANNEL_A], USER_ID);
  });

  it('delegates rotate with lowercased user id', async () => {
    const { service, repository } = setup();
    await service.rotate(TX, { channelIds: [CHANNEL_A], userId: USER_ID.toUpperCase() });
    expect(repository.rotateGenerations).toHaveBeenCalledWith(TX, [CHANNEL_A], USER_ID);
  });
});

describe('VoiceRevocationService: every call of one user (UL-565)', () => {
  it('records a forced end for each channel with a voice state', async () => {
    const { service, repository } = setup();
    repository.listStateChannelIds.mockResolvedValue([CHANNEL_A]);
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 3n },
    ]);

    await service.recordEverywhere(TX, USER_ID);

    expect(repository.listStateChannelIds).toHaveBeenCalledExactlyOnceWith(TX, USER_ID);
    expect(repository.lockStatesForRecord).toHaveBeenCalledExactlyOnceWith(
      TX,
      [CHANNEL_A],
      USER_ID,
    );
    expect(repository.insertRevocations).toHaveBeenCalledExactlyOnceWith(TX, [
      expect.objectContaining({ channelId: CHANNEL_A, generation: 3n, forced: true }),
    ]);
    expect(repository.forcePending).not.toHaveBeenCalled();
  });

  it('makes a pending revocation of the same generation forced', async () => {
    const { service, repository } = setup();
    const states = [{ channelId: CHANNEL_A, userId: USER_ID, generation: 3n }];
    repository.listStateChannelIds.mockResolvedValue([CHANNEL_A]);
    repository.lockStatesForRecord.mockResolvedValue(states);
    repository.listPendingRevocationGenerations.mockResolvedValue(
      new Map([[`${CHANNEL_A}:3`, { id: REV_ID_2, watched: false }]]),
    );

    await service.recordEverywhere(TX, USER_ID);

    expect(repository.forcePending).toHaveBeenCalledExactlyOnceWith(TX, USER_ID, states);
    expect(repository.insertRevocations).not.toHaveBeenCalled();
  });

  it('rotates each channel with a voice state', async () => {
    const { service, repository } = setup();
    repository.listStateChannelIds.mockResolvedValue([CHANNEL_A, CHANNEL_B]);

    await service.rotateEverywhere(TX, USER_ID);

    expect(repository.rotateGenerations).toHaveBeenCalledExactlyOnceWith(
      TX,
      [CHANNEL_A, CHANNEL_B],
      USER_ID,
    );
  });

  // The row the job read first does not say it is forced: a sign-out may have upgraded it since.
  it.each([1, 2])(
    'protocol %i: ends the bare call of a person who may read when the row is forced under the lock',
    async (protocolVersion) => {
      const { service, repository, rooms, access } = setup({ forcedUnderLock: true });
      repository.findById.mockResolvedValue(row({ protocolVersion, generation: 5n }));
      access.canReadChannelFacts.mockReturnValue(true);

      await expect(service.execute(REV_ID_1)).resolves.toBe('completed');

      // Never the next generation, which a person who joined again has under `generation`.
      expect(rooms.removeParticipant.mock.calls).toEqual([
        [CHANNEL_A, `v2:${USER_ID}:5`, CUTOFF],
        [CHANNEL_A, USER_ID, CUTOFF],
      ]);
      expect(repository.waitForBareCutoff).toHaveBeenCalledExactlyOnceWith(TX, CUTOFF);
      expect(repository.markCompleted).toHaveBeenCalledExactlyOnceWith(REV_ID_1);
    },
  );
});

describe('VoiceRevocationService.execute (UL-767)', () => {
  it('skips a missing or already completed row without any RPC', async () => {
    const { service, repository, rooms } = setup();
    repository.findById
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(row({ completedAt: new Date() }));

    await expect(service.execute(REV_ID_1)).resolves.toBe('skipped');
    await expect(service.execute(REV_ID_1)).resolves.toBe('skipped');
    expect(rooms.removeParticipant).not.toHaveBeenCalled();
    expect(repository.markCompleted).not.toHaveBeenCalled();
  });

  it.each([1, 2])(
    'skips a protocol %i row while voice is off and leaves it open for later',
    async (protocolVersion) => {
      const { service, repository, rooms } = setup({ voiceOff: true });
      repository.findById.mockResolvedValue(row({ protocolVersion }));

      await expect(service.execute(REV_ID_1)).resolves.toBe('skipped');
      expect(rooms.removeParticipant).not.toHaveBeenCalled();
      expect(repository.withLockedBareRevocation).not.toHaveBeenCalled();
      expect(repository.markCompleted).not.toHaveBeenCalled();

      rooms.enabled = true;
      await expect(service.execute(REV_ID_1)).resolves.toBe('completed');
      expect(repository.markCompleted).toHaveBeenCalledExactlyOnceWith(REV_ID_1);
    },
  );

  it('v2 removes ONLY generation identity of the row plus legacy bare, then marks completed', async () => {
    const { service, repository, rooms } = setup();
    repository.findById.mockResolvedValue(row({ generation: 5n }));

    await expect(service.execute(REV_ID_1)).resolves.toBe('completed');

    expect(rooms.removeParticipant.mock.calls).toEqual([
      [CHANNEL_A, `v2:${USER_ID}:5`, CUTOFF],
      [CHANNEL_A, USER_ID, CUTOFF],
    ]);
    expect(repository.markCompleted).toHaveBeenCalledExactlyOnceWith(REV_ID_1);
    expect(rooms.removeParticipant.mock.invocationCallOrder[1]).toBeLessThan(
      repository.markCompleted.mock.invocationCallOrder[0] ?? Infinity,
    );
    // Generation identity uses only the recorded generation; current state is never used to pick
    // the generation target, and bare removal goes through the locked transaction helper.
    expect(repository.findState).not.toHaveBeenCalled();
    expect(repository.withLockedBareRevocation).toHaveBeenCalledWith(
      CHANNEL_A,
      USER_ID,
      REV_ID_1,
      expect.any(Function),
    );
    expect(repository.waitForBareCutoff).toHaveBeenCalledExactlyOnceWith(TX, CUTOFF);
    expect(repository.waitForBareCutoff.mock.invocationCallOrder[0]).toBeLessThan(
      repository.markCompleted.mock.invocationCallOrder[0] ?? Infinity,
    );
  });

  it('v2 removes generation identity and marks completed but NEVER touches bare when access restored', async () => {
    const { service, repository, rooms, access } = setup();
    repository.findById.mockResolvedValue(row({ generation: 5n }));
    access.canReadChannelFacts.mockReturnValue(true);

    await expect(service.execute(REV_ID_1)).resolves.toBe('completed');

    expect(rooms.removeParticipant).toHaveBeenCalledExactlyOnceWith(
      CHANNEL_A,
      `v2:${USER_ID}:5`,
      CUTOFF,
    );
    expect(repository.markCompleted).toHaveBeenCalledExactlyOnceWith(REV_ID_1);
    expect(repository.waitForBareCutoff).not.toHaveBeenCalled();
  });

  it('v2 never marks completed when the generation RPC fails', async () => {
    const { service, repository, rooms } = setup();
    repository.findById.mockResolvedValue(row({ generation: 5n }));
    rooms.removeParticipant.mockRejectedValueOnce(new Error('network down'));

    await expect(service.execute(REV_ID_1)).rejects.toThrow('network down');
    expect(rooms.removeParticipant).toHaveBeenCalledTimes(1);
    expect(repository.markCompleted).not.toHaveBeenCalled();
  });

  it('v2 never marks completed when the legacy RPC fails after the generation RPC succeeded', async () => {
    const { service, repository, rooms } = setup();
    repository.findById.mockResolvedValue(row({ generation: 5n }));
    rooms.removeParticipant
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('LiveKit 500'));

    await expect(service.execute(REV_ID_1)).rejects.toThrow('LiveKit 500');
    expect(rooms.removeParticipant).toHaveBeenCalledTimes(2);
    expect(repository.markCompleted).not.toHaveBeenCalled();
  });

  it('v1 leaves the bare identity alone and completes when LOCKED canReadChannelFacts is true', async () => {
    const { service, repository, rooms, access } = setup();
    repository.findById.mockResolvedValue(row({ protocolVersion: 1, generation: 2n }));
    access.canReadChannelFacts.mockReturnValue(true);

    await service.execute(REV_ID_1);

    expect(rooms.removeParticipant).toHaveBeenCalledExactlyOnceWith(
      CHANNEL_A,
      `v2:${USER_ID}:2`,
      CUTOFF,
    );
    expect(repository.waitForBareCutoff).not.toHaveBeenCalled();
    expect(access.assertCanRead).not.toHaveBeenCalled();
    expect(repository.markCompleted).toHaveBeenCalledWith(REV_ID_1);
  });

  it('v1 removes bare and waits cutoff when locked read is denied, whatever the generation is now', async () => {
    const { service, repository, rooms, access } = setup();
    repository.findById.mockResolvedValue(row({ protocolVersion: 1, generation: 2n }));
    access.canReadChannelFacts.mockReturnValue(false);

    await service.execute(REV_ID_1);

    expect(rooms.removeParticipant.mock.calls).toEqual([
      [CHANNEL_A, `v2:${USER_ID}:2`, CUTOFF],
      [CHANNEL_A, USER_ID, CUTOFF],
    ]);
    expect(repository.waitForBareCutoff).toHaveBeenCalledExactlyOnceWith(TX, CUTOFF);
    expect(access.assertCanRead).not.toHaveBeenCalled();
    expect(repository.markCompleted).toHaveBeenCalledWith(REV_ID_1);
  });

  it('v1 retries without the bare RPC or completed_at when the locked facts read fails (DB error)', async () => {
    const { service, repository, rooms, access } = setup();
    repository.findById.mockResolvedValue(row({ protocolVersion: 1, generation: 2n }));
    repository.withLockedBareRevocation.mockRejectedValue(new Error('postgres unreachable'));

    await expect(service.execute(REV_ID_1)).rejects.toThrow('postgres unreachable');
    expect(rooms.removeParticipant).not.toHaveBeenCalledWith(CHANNEL_A, USER_ID, CUTOFF);
    expect(repository.waitForBareCutoff).not.toHaveBeenCalled();
    expect(repository.markCompleted).not.toHaveBeenCalled();
    expect(access.assertCanRead).not.toHaveBeenCalled();
  });

  it.each([1, 2])(
    'protocol %i: a LiveKit that does not answer fails before the voice state is locked',
    async (protocolVersion) => {
      const { service, repository, rooms } = setup();
      repository.findById.mockResolvedValue(row({ protocolVersion }));
      rooms.removeParticipant.mockRejectedValue(new Error('timeout'));

      await expect(service.execute(REV_ID_1)).rejects.toThrow('timeout');
      expect(rooms.removeParticipant).toHaveBeenCalledOnce();
      expect(repository.withLockedBareRevocation).not.toHaveBeenCalled();
      expect(repository.markCompleted).not.toHaveBeenCalled();
    },
  );

  it('reports the LiveKit error, not a failure of the cutoff wait after it', async () => {
    const { service, repository, rooms } = setup();
    repository.findById.mockResolvedValue(row());
    rooms.removeParticipant
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('rpc failed'));
    repository.waitForBareCutoff.mockRejectedValue(new Error('connection lost'));

    await expect(service.execute(REV_ID_1)).rejects.toThrow('rpc failed');
    expect(repository.markCompleted).not.toHaveBeenCalled();
  });

  it('v1 also never marks completed when the bare removal RPC fails', async () => {
    const { service, repository, rooms } = setup();
    repository.findById.mockResolvedValue(row({ protocolVersion: 1, generation: 1n }));
    rooms.removeParticipant
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('rpc failed'));

    await expect(service.execute(REV_ID_1)).rejects.toThrow('rpc failed');
    // LiveKit may have applied the cutoff all the same: the lock is held until it has passed.
    expect(repository.waitForBareCutoff).toHaveBeenCalledExactlyOnceWith(TX, CUTOFF);
    expect(repository.markCompleted).not.toHaveBeenCalled();
  });
});

describe('VoiceRevocationService: ended sessions (UL-1098)', () => {
  it('records the generation the session had, not the current one, and rotates nothing', async () => {
    const { service, repository } = setup();
    repository.listSessionGenerations.mockResolvedValue([
      { channelId: CHANNEL_A, generation: 4n, sessionId: 'ended' },
    ]);
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 5n, sessionId: 'live' },
    ]);

    await service.recordSessions(TX, USER_ID.toUpperCase(), ['ended']);

    expect(repository.listSessionGenerations).toHaveBeenCalledExactlyOnceWith(TX, USER_ID, [
      'ended',
    ]);
    expect(repository.lockStatesForRecord).toHaveBeenCalledExactlyOnceWith(
      TX,
      [CHANNEL_A],
      USER_ID,
    );
    expect(repository.insertRevocations.mock.calls[0]?.[1]).toMatchObject([
      { channelId: CHANNEL_A, generation: 4n, forced: false, sessionId: 'ended' },
    ]);
    expect(repository.rotateGenerations).not.toHaveBeenCalled();
  });

  it.each(['record', 'recordEverywhere'] as const)(
    '%s that meets a watched revocation adds one job for it, and no second revocation',
    async (how) => {
      const { service, repository, outbox } = setup();
      repository.listStateChannelIds.mockResolvedValue([CHANNEL_A]);
      repository.lockStatesForRecord.mockResolvedValue([
        { channelId: CHANNEL_A, userId: USER_ID, generation: 3n, sessionId: null },
      ]);
      repository.listPendingRevocationGenerations.mockResolvedValue(
        new Map([[`${CHANNEL_A}:3`, { id: REV_ID_2, watched: true }]]),
      );
      repository.mintIds.mockResolvedValue([OUTBOX_2]);

      if (how === 'record') await service.record(TX, { channelIds: [CHANNEL_A], userId: USER_ID });
      else await service.recordEverywhere(TX, USER_ID);

      expect(outbox.addMany).toHaveBeenCalledExactlyOnceWith(TX, 'voice.access_revoke_requested', [
        { id: OUTBOX_2, payload: { revocationId: REV_ID_2, once: true } },
      ]);
      expect(repository.insertRevocations).not.toHaveBeenCalled();
    },
  );

  it('reads nothing without a session or while voice is off', async () => {
    const on = setup();
    await on.service.recordSessions(TX, USER_ID, []);
    expect(on.repository.listSessionGenerations).not.toHaveBeenCalled();
    const off = setup({ voiceOff: true });
    await off.service.recordSessions(TX, USER_ID, ['session']);
    expect(off.repository.listSessionGenerations).not.toHaveBeenCalled();
  });

  it('all sessions: ends every call, one of an unknown session included, then rotates', async () => {
    const { service, repository } = setup();
    repository.listStateChannelIds.mockResolvedValue([CHANNEL_A]);
    repository.lockStatesForRecord.mockResolvedValue([
      { channelId: CHANNEL_A, userId: USER_ID, generation: 1n, sessionId: null },
    ]);

    await service.recordAllSessions(TX, USER_ID);

    expect(repository.insertRevocations.mock.calls[0]?.[1]).toMatchObject([
      { generation: 1n, forced: true },
    ]);
    expect(repository.rotateGenerations).toHaveBeenCalledExactlyOnceWith(TX, [CHANNEL_A], USER_ID);
    expect(repository.insertRevocations.mock.invocationCallOrder[0]!).toBeLessThan(
      repository.rotateGenerations.mock.invocationCallOrder[0]!,
    );
  });
});

describe('VoiceRevocationService.execute after a session ended (UL-1098)', () => {
  const PERMISSION = { canPublish: true };
  const START = 1_000_000;
  const connected = (generation?: string, sid = 'PA_1') => ({
    sid,
    attributes: generation === undefined ? {} : { generation },
    permission: PERMISSION,
  });

  function look(options: Parameters<typeof setup>[0] = {}, protocolVersion = 1) {
    const h = setup({ sessionEnded: true, liveSession: true, ...options });
    h.access.canReadChannelFacts.mockReturnValue(true);
    h.repository.findById.mockResolvedValue(row({ protocolVersion, generation: 1n }));
    const bareRemovals = () =>
      h.rooms.removeParticipant.mock.calls.filter(([, identity]) => identity === USER_ID);
    let watch: VoiceWatch | undefined;
    /** One look, `ms` after the first one, with the watch that the look before it returned. */
    const at = async (ms: number) => {
      vi.setSystemTime(START + ms);
      const outcome = await h.service.execute(REV_ID_1, watch);
      if (typeof outcome === 'string') return outcome;
      watch = outcome;
      return watch;
    };
    return { ...h, bareRemovals, at };
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['the generation of an ended session', '1'],
    ['no generation (a call from before the tokens carried one)', undefined],
  ])('ends a call with %s, though a live session asked for the last token', async (_n, g) => {
    const { service, rooms, repository, bareRemovals } = look();
    rooms.findParticipant.mockResolvedValue(connected(g));
    // LiveKit renewed the token on connect: the cutoff is read after the look.
    repository.freshRevokeCutoff.mockResolvedValueOnce(CUTOFF).mockResolvedValueOnce(CUTOFF + 2n);

    await expect(service.execute(REV_ID_1)).resolves.toBe('completed');

    expect(bareRemovals()).toEqual([[CHANNEL_A, USER_ID, CUTOFF + 2n]]);
    expect(repository.waitForBareCutoff).toHaveBeenCalledExactlyOnceWith(TX, CUTOFF + 2n);
  });

  it('keeps a live call and watches it until older tokens have expired, though LiveKit says it refused them', async () => {
    const { rooms, repository, bareRemovals, at } = look();
    rooms.findParticipant.mockResolvedValue(connected('2'));
    repository.isGenerationLive.mockResolvedValue(true);

    const watch = { began: START, since: START, seen: 'PA_1' };
    await expect(at(0)).resolves.toEqual(watch);
    await expect(at(VOICE_WATCH_EXPIRED_MS - 1)).resolves.toEqual(watch);
    expect(repository.markCompleted).not.toHaveBeenCalled();
    await expect(at(VOICE_WATCH_EXPIRED_MS)).resolves.toBe('completed');

    expect(repository.isGenerationLive).toHaveBeenCalledWith(TX, CHANNEL_A, USER_ID, '2');
    expect(rooms.revokeOlderTokens).toHaveBeenCalledTimes(2);
    expect(rooms.revokeOlderTokens).toHaveBeenCalledWith(CHANNEL_A, USER_ID, PERMISSION);
    expect(bareRemovals()).toEqual([]);
  });

  it('starts again when the live call is another participant: the ended session may have been in between', async () => {
    const { rooms, repository, bareRemovals, at } = look();
    repository.isGenerationLive.mockResolvedValue(true);
    rooms.findParticipant.mockResolvedValue(connected('2'));
    await at(0);
    rooms.findParticipant.mockResolvedValue(connected('2', 'PA_2'));
    const changed = VOICE_WATCH_EXPIRED_MS;
    await expect(at(changed)).resolves.toEqual({
      began: START,
      since: START + changed,
      seen: 'PA_2',
    });
    await expect(at(changed + VOICE_WATCH_EXPIRED_MS - 1)).resolves.toBeTypeOf('object');
    await expect(at(changed + VOICE_WATCH_EXPIRED_MS)).resolves.toBe('completed');
    expect(bareRemovals()).toEqual([]);
  });

  it('starts again when the room was empty at a look and the live call is back', async () => {
    const { rooms, repository, at } = look();
    repository.isGenerationLive.mockResolvedValue(true);
    await at(0);
    rooms.findParticipant.mockResolvedValue(connected('2'));
    await expect(at(VOICE_WATCH_EXPIRED_MS)).resolves.toMatchObject({
      since: START + VOICE_WATCH_EXPIRED_MS,
    });
  });

  it('a participant that keeps changing: ends the watch with one removal after 12 hours', async () => {
    const { rooms, repository, bareRemovals, at } = look();
    repository.isGenerationLive.mockResolvedValue(true);
    let joins = 0;
    rooms.findParticipant.mockImplementation(() =>
      Promise.resolve(connected('2', `PA_${String((joins += 1))}`)),
    );
    await at(0);
    await expect(at(VOICE_WATCH_MAX_MS - 1)).resolves.toBeTypeOf('object');
    expect(bareRemovals()).toEqual([]);
    await expect(at(VOICE_WATCH_MAX_MS)).resolves.toBe('completed');
    expect(bareRemovals()).toHaveLength(1);
  });

  it('the same limit holds when the last look finds nobody', async () => {
    const { rooms, repository, bareRemovals, at } = look();
    repository.isGenerationLive.mockResolvedValue(true);
    rooms.findParticipant.mockResolvedValue(connected('2'));
    await at(0);
    rooms.findParticipant.mockResolvedValue(null);
    await expect(at(VOICE_WATCH_MAX_MS - 1)).resolves.toBeTypeOf('object');
    await expect(at(VOICE_WATCH_MAX_MS)).resolves.toBe('completed');
    expect(bareRemovals()).toHaveLength(1);
  });

  it('a call that has settled is not removed, however long the watch took', async () => {
    const { rooms, repository, bareRemovals, at } = look();
    repository.isGenerationLive.mockResolvedValue(true);
    await at(0);
    rooms.findParticipant.mockResolvedValue(connected('2'));
    await at(VOICE_WATCH_MAX_MS - VOICE_WATCH_EXPIRED_MS);
    await expect(at(VOICE_WATCH_MAX_MS)).resolves.toBe('completed');
    expect(bareRemovals()).toEqual([]);
  });

  it('goes on watching when LiveKit fails to refuse the older tokens', async () => {
    const { rooms, repository, bareRemovals, at } = look();
    rooms.findParticipant.mockResolvedValue(connected('2'));
    rooms.revokeOlderTokens.mockRejectedValue(new Error('unavailable'));
    repository.isGenerationLive.mockResolvedValue(true);
    await at(0);
    await expect(at(VOICE_WATCH_EXPIRED_MS - 1)).resolves.toBeTypeOf('object');
    await expect(at(VOICE_WATCH_EXPIRED_MS)).resolves.toBe('completed');
    expect(bareRemovals()).toEqual([]);
  });

  it('an empty room: waits for a live session as long as a token lives, then refuses every token', async () => {
    const { bareRemovals, at } = look();
    await expect(at(0)).resolves.toEqual({ began: START, since: START, seen: null });
    await expect(at(VOICE_WATCH_EXPIRED_MS - 1)).resolves.toBeTypeOf('object');
    expect(bareRemovals()).toEqual([]);
    // The ended session may have come and gone between two looks, with a new token.
    await expect(at(VOICE_WATCH_EXPIRED_MS)).resolves.toBe('completed');
    expect(bareRemovals()).toEqual([[CHANNEL_A, USER_ID, CUTOFF]]);
  });

  it('nobody connected and no live session ever got a token: revokes what is out there at once', async () => {
    const { service, bareRemovals } = look({ liveSession: false });
    await expect(service.execute(REV_ID_1)).resolves.toBe('completed');
    expect(bareRemovals()).toEqual([[CHANNEL_A, USER_ID, CUTOFF]]);
  });

  it('protocol 2: watches a legacy call that is still connected after the switch', async () => {
    const { rooms, repository, bareRemovals, at } = look({}, 2);
    rooms.findParticipant.mockResolvedValue(connected('2'));
    repository.isGenerationLive.mockResolvedValue(true);
    await expect(at(0)).resolves.toEqual({ began: START, since: START, seen: 'PA_1' });
    expect(bareRemovals()).toEqual([]);
  });

  it('protocol 2 has no bare tokens to wait for', async () => {
    const { service, bareRemovals } = look({}, 2);
    await expect(service.execute(REV_ID_1)).resolves.toBe('completed');
    expect(bareRemovals()).toEqual([]);
  });

  it.each([{ sessionEnded: false }, { forcedUnderLock: true }])(
    'asks LiveKit nothing when it does not matter who is connected: %o',
    async (options) => {
      const { service, rooms } = look(options);
      await expect(service.execute(REV_ID_1)).resolves.toBe('completed');
      expect(rooms.findParticipant).not.toHaveBeenCalled();
    },
  );
});
