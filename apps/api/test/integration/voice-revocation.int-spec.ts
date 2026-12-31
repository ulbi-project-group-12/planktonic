// Durable LiveKit voice access revocation (UL-767, ADR-0010) on real Postgres, Redis and BullMQ.
// Only LiveKit's RPC client is fake: it records (room, identity, revokeTokenTs) and can fail on
// demand. The outbox relay, queue jobs, BullMQ Worker retries, recovery sweep, membership
// transactions, lock serialization and JWT identities are all real. `VOICE_ACCESS_PROTOCOL` is
// `generation` in vitest.integration.config.ts; stage-1 (`legacy`) paths are driven explicitly.
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getQueueToken } from '@nestjs/bullmq';
import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AccessToken, ServerError, TokenVerifier } from 'livekit-server-sdk';
import { type Job, Queue, Worker } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import type { Env } from '../../src/core/config/env.js';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { OutboxRelayService } from '../../src/core/outbox/outbox-relay.service.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { ChannelsRepository } from '../../src/modules/channels/channels.repository.js';
import { ChannelsService } from '../../src/modules/channels/channels.service.js';
import { MessagesService } from '../../src/modules/messages/messages.service.js';
import { ReadStateService } from '../../src/modules/read-state/read-state.service.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { VoiceRevocationProcessor } from '../../src/modules/voice/voice-revocation.processor.js';
import { VoiceRevocationRepository } from '../../src/modules/voice/voice-revocation.repository.js';
import {
  VOICE_WATCH_EXPIRED_MS,
  VoiceRevocationService,
  type VoiceWatch,
} from '../../src/modules/voice/voice-revocation.service.js';
import {
  VOICE_ROOMS,
  VoiceRoomsService,
  type VoiceRoomClient,
} from '../../src/modules/voice/voice-rooms.service.js';
import { VoiceRepository } from '../../src/modules/voice/voice.repository.js';
import { VoiceService } from '../../src/modules/voice/voice.service.js';
import { WorkspaceRepository } from '../../src/modules/workspace/workspace.repository.js';
import { WorkspaceService } from '../../src/modules/workspace/workspace.service.js';
import { VoiceTokenResponseSchema, WorkspaceSlug } from '@app/contracts';
import {
  ChannelRole,
  ChannelType,
  ProjectRole,
  WsRole,
} from '../../src/generated/prisma/client.js';
import { WorkerModule } from '../../src/worker.module.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
});

interface FakeCall {
  room: string;
  identity: string;
  revokeTokenTs?: bigint;
}

/** The fake participant of `fakeLiveKit` has been the connected one for so long (UL-1098). */
function watchedFor(ms: number): VoiceWatch {
  return { began: Date.now() - ms, since: Date.now() - ms, seen: 'PA_1' };
}

function fakeLiveKit() {
  const calls: FakeCall[] = [];
  let onRemove:
    | ((room: string, identity: string, options?: { revokeTokenTs?: bigint }) => Promise<void>)
    | undefined;
  const client: VoiceRoomClient = {
    async removeParticipant(room, identity, options) {
      calls.push({ room, identity, revokeTokenTs: options?.revokeTokenTs });
      if (onRemove) await onRemove(room, identity, options);
    },
    getParticipant() {
      return live.generation === undefined
        ? Promise.reject(new ServerError('not_found', 'no participant', 404, 'not_found'))
        : Promise.resolve({
            sid: 'PA_1',
            attributes: { generation: live.generation },
            permission: {} as never,
          });
    },
    updateParticipant: () => Promise.resolve(),
  };
  /** The generation of the connected bare participant (UL-1098); nobody is connected by default. */
  const live: { generation?: string } = {};
  return {
    client,
    calls,
    live,
    setHandler(fn?: typeof onRemove) {
      onRemove = fn;
    },
  };
}

function makeQueue(): Queue {
  const queue = new Queue(QUEUES.voiceAccess, {
    connection: { url: process.env.REDIS_URL! },
  });
  cleanups.push(() => queue.close());
  return queue;
}

/** A real BullMQ Worker on `voice.access` running `handler`. */
function startBullWorker(handler: (job: Job) => Promise<unknown>): Worker {
  const worker = new Worker(QUEUES.voiceAccess, handler, {
    connection: { url: process.env.REDIS_URL! },
    concurrency: 2,
  });
  worker.on('error', () => undefined);
  cleanups.push(() => worker.close());
  return worker;
}

function prismaService(): PrismaService {
  return stand.prisma as unknown as PrismaService;
}

/**
 * Production revocation service wired to fake LiveKit RPCs and a ConfigService for `protocol`.
 * `voice: 'off'` is a process with empty LIVEKIT_* settings.
 */
function harness(
  protocol: 'legacy' | 'generation' = 'generation',
  fake = fakeLiveKit(),
  queue = makeQueue(),
  voice: 'on' | 'off' = 'on',
) {
  const app = stand.apps[0]!;
  const baseConfig = app.get(ConfigService<Env>);
  const config = {
    get: (name: string, opts?: unknown) =>
      name === 'VOICE_ACCESS_PROTOCOL'
        ? protocol
        : baseConfig.get(name as keyof Env, opts as never),
  } as unknown as ConfigService<Env>;
  const repository = new VoiceRevocationRepository(prismaService());
  const outboxRepository = new OutboxRepository(prismaService());
  const outbox = new OutboxService(outboxRepository);
  const roomsService = new VoiceRoomsService(
    voice === 'on' ? { client: fake.client, roomPrefix: 'int-test' } : null,
  );
  const access = app.get(AccessService, { strict: false });
  const service = new VoiceRevocationService(repository, outbox, config, roomsService, access);
  const processor = new VoiceRevocationProcessor(service, repository, queue);
  const moduleRef = {
    get: (token: unknown) => {
      if (token === getQueueToken(QUEUES.voiceAccess)) return queue;
      throw new Error(`Unexpected queue token: ${String(token)}`);
    },
  } as unknown as ModuleRef;
  const relay = new OutboxRelayService(outboxRepository, moduleRef);
  return { repository, outboxRepository, service, roomsService, queue, processor, relay };
}

async function createSession(userId: string): Promise<string> {
  const { id } = await stand.prisma.session.create({
    data: {
      userId,
      refreshTokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
    select: { id: true },
  });
  return id;
}

/** A user with a live session: a join token is signed for one (UL-565). */
async function createUser(name: string, tag: string) {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${tag}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true, name: true },
  });
  return { ...user, sessionId: await createSession(user.id) };
}

/**
 * Workspace (unique slug per call) with PUBLIC, PRIVATE, GROUP and DM, where `member` can read
 * all four: project membership + PRIVATE/DM/GROUP channel_members rows.
 */
async function fixture() {
  const tag = randomUUID().slice(0, 8);
  const slug = `t-${tag}`;
  const member = await createUser('member', tag);
  const peer = await createUser('peer', tag);
  const ownerId = DEFAULT_AUTHOR_ID;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `Team ${tag}`,
      slug,
      members: {
        create: [
          { userId: ownerId, role: WsRole.OWNER },
          { userId: member.id, role: WsRole.MEMBER },
          { userId: peer.id, role: WsRole.MEMBER },
        ],
      },
    },
    select: { id: true, slug: true },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [
          { userId: ownerId, role: ProjectRole.ADMIN },
          { userId: member.id, role: ProjectRole.MEMBER },
        ],
      },
    },
    select: { id: true, key: true },
  });
  const pub = await stand.prisma.channel.create({
    data: {
      workspaceId: workspace.id,
      projectId: project.id,
      type: ChannelType.PUBLIC,
      name: 'general',
      createdById: ownerId,
    },
    select: { id: true },
  });
  const priv = await stand.prisma.channel.create({
    data: {
      workspaceId: workspace.id,
      projectId: project.id,
      type: ChannelType.PRIVATE,
      name: 'secret',
      createdById: ownerId,
      members: {
        create: [
          { userId: ownerId, role: ChannelRole.ADMIN },
          { userId: member.id, role: ChannelRole.MEMBER },
        ],
      },
    },
    select: { id: true },
  });
  const group = await stand.prisma.channel.create({
    data: {
      workspaceId: workspace.id,
      type: ChannelType.GROUP,
      createdById: ownerId,
      members: {
        create: [
          { userId: ownerId, role: ChannelRole.MEMBER },
          { userId: member.id, role: ChannelRole.MEMBER },
        ],
      },
    },
    select: { id: true },
  });
  const dm = await stand.prisma.channel.create({
    data: {
      workspaceId: workspace.id,
      type: ChannelType.DM,
      createdById: ownerId,
      dmKey: `${workspace.id}:${[ownerId, member.id].sort().join(':')}`,
      members: {
        create: [
          { userId: ownerId, role: ChannelRole.MEMBER },
          { userId: member.id, role: ChannelRole.MEMBER },
        ],
      },
    },
    select: { id: true },
  });
  return { workspace, project, pub, priv, group, dm, ownerId, member, peer, slug };
}

async function tokenSub(
  slug: string,
  user: { id: string; name: string; sessionId: string },
  channelId: string,
): Promise<string> {
  const app = stand.apps[0]!;
  const token = await app
    .get(VoiceService, { strict: false })
    .issueToken(slug, channelId, user, user.sessionId);
  const config = app.get(ConfigService<Env>);
  const claims = await new TokenVerifier(
    config.getOrThrow('LIVEKIT_API_KEY', { infer: true }),
    config.getOrThrow('LIVEKIT_API_SECRET', { infer: true }),
  ).verify(VoiceTokenResponseSchema.parse(token).token);
  return claims.sub!;
}

function legacyVoiceService(): VoiceService {
  const app = stand.apps[0]!;
  const baseConfig = app.get(ConfigService<Env>);
  const legacyConfig = {
    get: (name: string, opts?: unknown) =>
      name === 'VOICE_ACCESS_PROTOCOL'
        ? 'legacy'
        : baseConfig.get(name as keyof Env, opts as never),
  } as unknown as ConfigService<Env>;
  return new VoiceService(
    app.get(AccessService, { strict: false }),
    app.get(VoiceRepository, { strict: false }),
    legacyConfig,
    app.get(VoiceRevocationService, { strict: false }),
  );
}

async function lockWaiters(): Promise<number> {
  const [row] = await stand.prisma.$queryRaw<{ n: bigint }[]>`
    SELECT count(*)::bigint AS n FROM pg_stat_activity
    WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock'
  `;
  return Number(row?.n ?? 0);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function backdateRevs(date = new Date(Date.now() - 5 * 60_000)) {
  return stand.prisma.voiceRevocation.updateMany({ data: { createdAt: date } });
}

async function waitCompleted(repository: VoiceRevocationRepository, id: string) {
  await waitFor(async () => {
    if ((await repository.findById(id))?.completedAt === null) {
      throw new Error(`Revocation ${id} is not completed yet`);
    }
  });
}

describe('voice access revocation (UL-767)', () => {
  it(
    'rolls back membership deletion, state, revocation and outbox together',
    { timeout: caseTimeout(1) },
    async () => {
      const { slug, priv, member } = await fixture();
      const h = harness();
      const chanRepo = stand.apps[0]!.get(ChannelsRepository, { strict: false });
      const wsRepo = stand.apps[0]!.get(WorkspaceRepository, { strict: false });

      await expect(
        chanRepo.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id, async (tx, ids) => {
          await h.service.record(tx, { channelIds: ids, userId: member.id });
          throw new Error('forced channel rollback');
        }),
      ).rejects.toThrow('forced channel rollback');

      expect(
        await stand.prisma.channelMember.findFirst({
          where: { channelId: priv.id, userId: member.id },
        }),
      ).not.toBeNull();
      expect(await stand.prisma.voiceAccessState.count()).toBe(0);
      expect(await stand.prisma.voiceRevocation.count()).toBe(0);
      expect(await stand.prisma.outbox.count()).toBe(0);

      await expect(
        wsRepo.removeMember(
          (await stand.prisma.workspace.findUniqueOrThrow({ where: { slug } })).id,
          member.id,
          WsRole.MEMBER,
          DEFAULT_AUTHOR_ID,
          () => true,
          () => 'member',
          async (tx, ids) => {
            await h.service.record(tx, { channelIds: ids, userId: member.id });
            throw new Error('forced workspace rollback');
          },
        ),
      ).rejects.toThrow('forced workspace rollback');

      expect(
        await stand.prisma.workspaceMember.findUnique({
          where: {
            workspaceId_userId: {
              workspaceId: (await stand.prisma.workspace.findUniqueOrThrow({ where: { slug } })).id,
              userId: member.id,
            },
          },
        }),
      ).not.toBeNull();
      expect(await stand.prisma.voiceRevocation.count()).toBe(0);
      expect(await stand.prisma.outbox.count()).toBe(0);
      expect(await stand.prisma.voiceAccessState.count()).toBe(0);
      expect(
        await h.queue.getJobCountByTypes('waiting', 'active', 'delayed', 'completed', 'failed'),
      ).toBe(0);
    },
  );

  it(
    'commits revocation + outbox, relay marks only processedAt, worker marks completedAt after RPCs',
    { timeout: caseTimeout(2) },
    async () => {
      const { slug, pub, member } = await fixture();
      const fake = fakeLiveKit();
      const h = harness('generation', fake);
      await stand.apps[0]!.get(WorkspaceService, { strict: false }).leaveProject(
        slug,
        'WEB',
        member.id,
      );

      const pubRev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: pub.id, userId: member.id, generation: 1n },
      });
      expect(pubRev.protocolVersion).toBe(2);
      expect(pubRev.completedAt).toBeNull();
      const outboxRow = await stand.prisma.outbox.findUniqueOrThrow({
        where: { id: pubRev.jobId },
      });
      expect(outboxRow.type).toBe('voice.access_revoke_requested');
      expect(outboxRow.processedAt).toBeNull();

      expect(await h.relay.relay()).toBeGreaterThanOrEqual(1);
      expect(
        (await stand.prisma.outbox.findUniqueOrThrow({ where: { id: pubRev.jobId } })).processedAt,
      ).not.toBeNull();
      const job = await h.queue.getJob(pubRev.jobId);
      expect(job?.data).toEqual({ revocationId: pubRev.id });
      expect(job?.opts.attempts).toBe(5);
      expect(job?.opts.backoff).toMatchObject({ type: 'exponential', delay: 2_000 });
      // Enqueue alone never confirms the revocation.
      expect((await h.repository.findById(pubRev.id))?.completedAt).toBeNull();

      startBullWorker((j) => h.processor.process(j));
      await waitCompleted(h.repository, pubRev.id);
      const pubRoomCalls = fake.calls.filter((c) => c.room === `int-test:ch_${pub.id}`);
      expect(pubRoomCalls.map((c) => c.identity)).toEqual([`v2:${member.id}:1`, member.id]);
      expect(pubRoomCalls[0]?.revokeTokenTs).toBeDefined();

      // Idempotent duplicate delivery: completed row is skipped without new RPCs.
      const countBefore = fake.calls.length;
      await expect(h.service.execute(pubRev.id)).resolves.toBe('skipped');
      expect(fake.calls.length).toBe(countBefore);
    },
  );

  it(
    'restart: a job with no worker runs when a new WorkerModule starts and registers its scheduler',
    { timeout: 30_000 },
    async () => {
      const { slug, priv, member } = await fixture();
      const fake = fakeLiveKit();
      const h = harness('generation', fake);
      await stand.apps[0]!.get(ChannelsService, { strict: false }).removeMember(
        slug,
        priv.id,
        DEFAULT_AUTHOR_ID,
        member.id,
      );
      await h.relay.relay();
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      expect(await h.queue.getJobState(rev.jobId)).toBe('waiting');
      expect(fake.calls).toHaveLength(0);

      const workerRef = await Test.createTestingModule({ imports: [WorkerModule] })
        .overrideProvider(VOICE_ROOMS)
        .useValue({ client: fake.client, roomPrefix: 'int-test' })
        .overrideProvider(INSTANCE_ID)
        .useValue(`voice-test-${randomUUID().slice(0, 8)}`)
        .compile();
      await workerRef.init();
      try {
        await waitCompleted(h.repository, rev.id);
        expect(fake.calls.map((c) => c.identity)).toEqual(
          expect.arrayContaining([`v2:${member.id}:1`, member.id]),
        );
        const scheduler = await h.queue.getJobScheduler('voice-access-revocation-recovery');
        expect(scheduler).not.toBeNull();
      } finally {
        await workerRef.close();
      }
    },
  );

  it(
    'recovery re-runs a completed BullMQ job whose row was never acknowledged (idempotently)',
    { timeout: caseTimeout(2) },
    async () => {
      const { slug, priv, member } = await fixture();
      const fake = fakeLiveKit();
      const h = harness('generation', fake);
      await stand.apps[0]!.get(ChannelsService, { strict: false }).removeMember(
        slug,
        priv.id,
        DEFAULT_AUTHOR_ID,
        member.id,
      );
      await h.relay.relay();
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      // BullMQ job completes without touching the row (simulates lost ack after a job handler bug).
      const dummy = startBullWorker(() => Promise.resolve('done'));
      await waitFor(async () => {
        if ((await h.queue.getJobState(rev.jobId)) !== 'completed') {
          throw new Error('Job did not complete yet');
        }
      });
      await dummy.close();
      expect((await h.repository.findById(rev.id))?.completedAt).toBeNull();

      await backdateRevs();
      const result = await h.processor.recover();
      expect(result.retried).toBe(1);
      startBullWorker((j) => h.processor.process(j));
      await waitCompleted(h.repository, rev.id);
    },
  );

  it(
    'recovers after total loss of app Redis (flushDb on the test DB only) with the same jobId',
    { timeout: caseTimeout(2) },
    async () => {
      const redisUrl = process.env.REDIS_URL!;
      expect(Number(new URL(redisUrl).pathname.slice(1))).toBeGreaterThan(0);
      expect(process.env.DATABASE_URL).toContain('_test');

      const { slug, priv, member } = await fixture();
      const fake = fakeLiveKit();
      const h = harness('generation', fake);
      await stand.apps[0]!.get(ChannelsService, { strict: false }).removeMember(
        slug,
        priv.id,
        DEFAULT_AUTHOR_ID,
        member.id,
      );
      await h.relay.relay();
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      expect(await h.queue.getJobState(rev.jobId)).toBe('waiting');

      await stand.redis.flushDb();
      expect(await h.queue.getJobState(rev.jobId)).toBe('unknown');
      expect((await h.repository.findById(rev.id))?.completedAt).toBeNull();

      await backdateRevs();
      const result = await h.processor.recover();
      expect(result.added).toBeGreaterThanOrEqual(1);
      expect(await h.queue.getJobState(rev.jobId)).not.toBe('unknown');

      startBullWorker((j) => h.processor.process(j));
      await waitCompleted(h.repository, rev.id);
      expect(fake.calls.map((c) => c.identity)).toEqual(
        expect.arrayContaining([`v2:${member.id}:1`, member.id]),
      );
    },
  );

  it(
    'exhaustion/recovery has no terminal cap: attempts run out repeatedly until LiveKit heals, then completes',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, priv, member } = await fixture();
      const fake = fakeLiveKit();
      fake.setHandler(() =>
        Promise.reject(new ServerError('internal', 'livekit unavailable', 500)),
      );
      const h = harness('generation', fake);
      await stand.apps[0]!.get(ChannelsService, { strict: false }).removeMember(
        slug,
        priv.id,
        DEFAULT_AUTHOR_ID,
        member.id,
      );
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      // Small test attempts (2, fixed 50 ms) to exhaust fast; production relay uses 5/backoff.
      await stand.prisma.outbox.update({
        where: { id: rev.jobId },
        data: { processedAt: new Date() },
      });
      await h.queue.add(
        'revoke',
        { revocationId: rev.id },
        { jobId: rev.jobId, attempts: 2, backoff: { type: 'fixed', delay: 50 } },
      );
      await backdateRevs();

      const worker = startBullWorker((j) => h.processor.process(j));
      await waitFor(async () => {
        if ((await h.queue.getJobState(rev.jobId)) !== 'failed') {
          throw new Error('Job has not exhausted its 2 attempts yet');
        }
      });
      expect((await h.queue.getJob(rev.jobId))?.attemptsMade).toBe(2);
      expect((await h.repository.findById(rev.id))?.completedAt).toBeNull();

      // First recovery cycle still fails and exhausts again; row is still pending (no cap).
      const first = await h.processor.recover();
      expect(first.retried).toBe(1);
      await waitFor(async () => {
        const attempts = (await h.queue.getJob(rev.jobId))?.attemptsMade ?? 0;
        if ((await h.queue.getJobState(rev.jobId)) !== 'failed' || attempts < 2) {
          throw new Error('Second exhaustion not reached yet');
        }
      });
      expect((await h.repository.findById(rev.id))?.completedAt).toBeNull();

      // LiveKit heals: next recovery cycle (no manual attempts reset needed) succeeds.
      fake.setHandler(undefined);
      await h.processor.recover();
      await waitCompleted(h.repository, rev.id);
      await worker.close();
    },
  );

  it(
    're-add before first attempt: operation of generation N never removes N+1 identity',
    { timeout: caseTimeout(2) },
    async () => {
      const { slug, pub, member } = await fixture();
      expect(await tokenSub(slug, member, pub.id)).toBe(`v2:${member.id}:1`);

      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      await ws.removeProjectMember(slug, 'WEB', DEFAULT_AUTHOR_ID, member.id);
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: pub.id, userId: member.id },
      });

      await ws.addProjectMember(slug, 'WEB', DEFAULT_AUTHOR_ID, member.id);
      expect(await tokenSub(slug, member, pub.id)).toBe(`v2:${member.id}:2`);

      const fake = fakeLiveKit();
      const h = harness('generation', fake);
      await expect(h.service.execute(rev.id)).resolves.toBe('completed');
      // Generation N removed; bare identity is NOT removed because access was restored.
      expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${member.id}:1`]);
    },
  );

  it(
    're-add between retries and DURING an RPC: retries still touch only generation N and protect bare',
    { timeout: caseTimeout(2) },
    async () => {
      const a = await fixture();
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      const fake = fakeLiveKit();
      fake.setHandler(() =>
        Promise.reject(new ServerError('internal', 'first attempt fails', 500)),
      );
      const h = harness('generation', fake);

      await ws.removeProjectMember(a.slug, 'WEB', DEFAULT_AUTHOR_ID, a.member.id);
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: a.pub.id, userId: a.member.id },
      });
      await expect(h.service.execute(rev.id)).rejects.toThrow();
      expect((await h.repository.findById(rev.id))?.completedAt).toBeNull();

      await ws.addProjectMember(a.slug, 'WEB', DEFAULT_AUTHOR_ID, a.member.id);
      expect(await tokenSub(a.slug, a.member, a.pub.id)).toBe(`v2:${a.member.id}:2`);
      fake.calls.length = 0;
      fake.setHandler(undefined);
      await h.service.execute(rev.id);
      expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${a.member.id}:1`]);

      // Re-add happens inside the first RPC call (execute holds no DB transaction open during RPC).
      const b = await fixture();
      const fake2 = fakeLiveKit();
      const h2 = harness('generation', fake2);
      await ws.removeProjectMember(b.slug, 'WEB', DEFAULT_AUTHOR_ID, b.member.id);
      const rev2 = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: b.pub.id, userId: b.member.id },
      });
      let readded = false;
      fake2.setHandler(async () => {
        if (readded) return;
        readded = true;
        await ws.addProjectMember(b.slug, 'WEB', DEFAULT_AUTHOR_ID, b.member.id);
        expect(await tokenSub(b.slug, b.member, b.pub.id)).toBe(`v2:${b.member.id}:2`);
      });
      await h2.service.execute(rev2.id);
      expect(fake2.calls.map((c) => c.identity)).toEqual([`v2:${b.member.id}:1`]);
    },
  );

  it(
    'repeated revoke after re-add creates separate N and N+1 rows; PRIVATE accept rotates only on creation',
    { timeout: caseTimeout(2) },
    async () => {
      const { slug, priv, member } = await fixture();
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      await channels.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);

      await stand.prisma.channelInvite.create({
        data: {
          channelId: priv.id,
          recipientId: member.id,
          createdById: DEFAULT_AUTHOR_ID,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const invite = await stand.prisma.channelInvite.findFirstOrThrow({
        where: { channelId: priv.id, recipientId: member.id },
      });
      await channels.acceptInvite(slug, priv.id, invite.id, member.id);
      await expect(channels.acceptInvite(slug, priv.id, invite.id, member.id)).rejects.toThrow();
      const state = await stand.prisma.voiceAccessState.findUniqueOrThrow({
        where: { channelId_userId: { channelId: priv.id, userId: member.id } },
      });
      expect(state.generation).toBe(2n);

      await channels.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);
      const rows = await stand.prisma.voiceRevocation.findMany({
        where: { channelId: priv.id, userId: member.id },
        orderBy: { generation: 'asc' },
      });
      expect(rows.map((r) => r.generation)).toEqual([1n, 2n]);
      expect(new Set(rows.map((r) => r.jobId)).size).toBe(2);
    },
  );

  it(
    'backfill SQL from the migration matches channel ACL rules and ON CONFLICT DO NOTHING',
    { timeout: caseTimeout(1) },
    async () => {
      const { pub, priv, group, dm, member, ownerId, workspace, project } = await fixture();
      const deactivated = await createUser('deactivated', workspace.id.slice(0, 8));
      await stand.prisma.workspaceMember.create({
        data: { workspaceId: workspace.id, userId: deactivated.id, role: WsRole.MEMBER },
      });
      await stand.prisma.projectMember.create({
        data: { projectId: project.id, userId: deactivated.id, role: ProjectRole.MEMBER },
      });
      await stand.prisma.channelMember.create({
        data: { channelId: priv.id, userId: deactivated.id, role: ChannelRole.MEMBER },
      });
      await stand.prisma.user.update({
        where: { id: deactivated.id },
        data: { deactivatedAt: new Date() },
      });
      await stand.prisma.voiceAccessState.create({
        data: { channelId: pub.id, userId: member.id, generation: 9n },
      });
      await stand.prisma.voiceAccessState.deleteMany({
        where: { NOT: { channelId: pub.id, userId: member.id } },
      });

      const migrationPath = fileURLToPath(
        new URL(
          '../../prisma/migrations/20261225075102_voice_access_revocation/migration.sql',
          import.meta.url,
        ),
      );
      const sql = (readFileSync(migrationPath, 'utf8').split(/-- Backfill:[^\n]*\n/)[1] ?? '')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n');
      const statements = sql
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      expect(statements.length).toBe(3);
      for (const stmt of statements) await stand.prisma.$executeRawUnsafe(stmt);

      const states = await stand.prisma.voiceAccessState.findMany();
      const byPair = (channelId: string, userId: string) =>
        states.find((s) => s.channelId === channelId && s.userId === userId);
      expect(byPair(pub.id, member.id)?.generation).toBe(9n);
      expect(byPair(pub.id, ownerId)).toBeDefined();
      expect(byPair(priv.id, member.id)).toBeDefined();
      expect(byPair(priv.id, deactivated.id)).toBeUndefined();
      expect(byPair(group.id, member.id)).toBeDefined();
      expect(byPair(dm.id, member.id)).toBeDefined();
    },
  );

  it('GROUP leave revokes and removes channel_members', { timeout: caseTimeout(2) }, async () => {
    const { slug, group, member } = await fixture();
    const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
    await channels.leaveChannel(WorkspaceSlug.parse(slug), group.id, member.id);
    expect(
      await stand.prisma.voiceRevocation.count({
        where: { channelId: group.id, userId: member.id },
      }),
    ).toBe(1);
    expect(
      await stand.prisma.channelMember.findFirst({
        where: { channelId: group.id, userId: member.id },
      }),
    ).toBeNull();
    const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
      where: { channelId: group.id, userId: member.id },
    });
    const fake = fakeLiveKit();
    const h = harness('generation', fake);
    await h.service.execute(rev.id);
    expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${member.id}:1`, member.id]);
  });

  it(
    'workspace removal covers all channels and rejoin rotates retained DM/GROUP only',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, workspace, pub, group, dm, member } = await fixture();
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      await ws.removeMember(slug, DEFAULT_AUTHOR_ID, member.id);

      const revs = await stand.prisma.voiceRevocation.findMany({ where: { userId: member.id } });
      for (const channel of [pub, group, dm]) {
        expect(revs.some((r) => r.channelId === channel.id)).toBe(true);
      }
      const dmBefore = await stand.prisma.voiceAccessState.findUniqueOrThrow({
        where: { channelId_userId: { channelId: dm.id, userId: member.id } },
      });
      expect(dmBefore.generation).toBe(1n);
      expect(
        await stand.prisma.channelMember.findFirst({
          where: { channelId: dm.id, userId: member.id },
        }),
      ).not.toBeNull();

      const token = `invite-${workspace.id}`;
      await stand.prisma.invite.create({
        data: {
          workspaceId: workspace.id,
          createdById: DEFAULT_AUTHOR_ID,
          role: WsRole.MEMBER,
          tokenHash: createHash('sha256').update(token).digest('hex'),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const accepted = await ws.acceptInvite(token, member.id);
      expect(accepted.outcome).toBe('joined');

      const dmAfter = await stand.prisma.voiceAccessState.findUniqueOrThrow({
        where: { channelId_userId: { channelId: dm.id, userId: member.id } },
      });
      expect(dmAfter.generation).toBe(2n);
      const groupAfter = await stand.prisma.voiceAccessState.findUniqueOrThrow({
        where: { channelId_userId: { channelId: group.id, userId: member.id } },
      });
      expect(groupAfter.generation).toBe(2n);
      const pubState = await stand.prisma.voiceAccessState.findUniqueOrThrow({
        where: { channelId_userId: { channelId: pub.id, userId: member.id } },
      });
      expect(pubState.generation).toBe(1n);
      expect(await tokenSub(slug, member, dm.id)).toBe(`v2:${member.id}:2`);

      // Execute every pending gen-1 revocation: N+1 DM identity must never be targeted.
      const fake = fakeLiveKit();
      const h = harness('generation', fake);
      for (const r of await stand.prisma.voiceRevocation.findMany({
        where: { completedAt: null },
      })) {
        await h.service.execute(r.id);
      }
      expect(fake.calls.map((c) => c.identity)).not.toContain(`v2:${member.id}:2`);
      expect(fake.calls.map((c) => c.identity)).toContain(`v2:${member.id}:1`);
    },
  );

  it(
    'rolling compatibility: legacy/generation coexist, v1 skip rules, old relay leaves rows, rollback drains v2',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, pub, priv, member } = await fixture();
      const app = stand.apps[0]!;
      const baseConfig = app.get(ConfigService<Env>);
      const legacyConfig = {
        get: (name: string, opts?: unknown) =>
          name === 'VOICE_ACCESS_PROTOCOL'
            ? 'legacy'
            : baseConfig.get(name as keyof Env, opts as never),
      } as unknown as ConfigService<Env>;
      const verifier = new TokenVerifier(
        baseConfig.getOrThrow('LIVEKIT_API_KEY', { infer: true }),
        baseConfig.getOrThrow('LIVEKIT_API_SECRET', { infer: true }),
      );
      const legacyVoice = new VoiceService(
        app.get(AccessService, { strict: false }),
        app.get(VoiceRepository, { strict: false }),
        legacyConfig,
        app.get(VoiceRevocationService, { strict: false }),
      );
      const genVoice = app.get(VoiceService, { strict: false });
      const bareJwt = await legacyVoice.issueToken(slug, pub.id, member, member.sessionId);
      const genJwt = await genVoice.issueToken(slug, pub.id, member, member.sessionId);
      expect((await verifier.verify(bareJwt.token)).sub).toBe(member.id);
      expect((await verifier.verify(genJwt.token)).sub).toBe(`v2:${member.id}:1`);

      const fake = fakeLiveKit();
      const legacyH = harness('legacy', fake);
      const chanRepo = app.get(ChannelsRepository, { strict: false });

      // Remove PRIVATE with protocol_version = 1 recorded via legacy service callback.
      await chanRepo.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id, async (tx, ids) => {
        await legacyH.service.record(tx, { channelIds: ids, userId: member.id });
      });
      const v1 = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id, protocolVersion: 1 },
      });
      expect(v1.generation).toBe(1n);

      // An old relay (known types without voice) leaves the voice outbox row unprocessed.
      await legacyH.outboxRepository.relayBatch(['debug.ping'], 100, () =>
        Promise.reject(new Error('old relay must not select voice rows')),
      );
      expect(
        (await stand.prisma.outbox.findUniqueOrThrow({ where: { id: v1.jobId } })).processedAt,
      ).toBeNull();
      expect(await legacyH.relay.relay()).toBeGreaterThanOrEqual(1);

      // v2 worker executing a v1 operation when access is still denied ends the bare identity (and
      // the generation one, which nobody holds in protocol 1).
      const workerV2 = harness('generation', fake);
      const channelsService = app.get(ChannelsService, { strict: false });
      await workerV2.service.execute(v1.id);
      expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${member.id}:1`, member.id]);
      expect(fake.calls[0]?.room).toBe(`int-test:ch_${priv.id}`);

      // Second v1 operation after real PRIVATE invite re-add (rotates state to generation 2).
      fake.calls.length = 0;
      const reaccept = async () => {
        await stand.prisma.channelInvite.create({
          data: {
            channelId: priv.id,
            recipientId: member.id,
            createdById: DEFAULT_AUTHOR_ID,
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
        const invite = await stand.prisma.channelInvite.findFirstOrThrow({
          where: { channelId: priv.id, recipientId: member.id },
        });
        await channelsService.acceptInvite(slug, priv.id, invite.id, member.id);
      };
      await reaccept();
      await chanRepo.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id, async (tx, ids) => {
        await legacyH.service.record(tx, { channelIds: ids, userId: member.id });
      });
      const v1Gen2 = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id, protocolVersion: 1, generation: 2n },
      });
      // Re-added again (rotates state to 3): v1Gen2 must not remove the current bare call.
      await reaccept();
      await workerV2.service.execute(v1Gen2.id);
      expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${member.id}:2`]);
      fake.calls.length = 0;
      expect((await workerV2.repository.findById(v1Gen2.id))?.completedAt).not.toBeNull();

      // Third v1 operation: remove at gen 3, then old API re-add (raw insert, no rotate) restores
      // read access with unchanged generation → AccessService confirms read → skip bare removal.
      await stand.prisma.channelInvite.deleteMany({
        where: { channelId: priv.id, recipientId: member.id },
      });
      await chanRepo.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id, async (tx, ids) => {
        await legacyH.service.record(tx, { channelIds: ids, userId: member.id });
      });
      const currentGen = (await workerV2.repository.findState(priv.id, member.id))!.generation;
      const v1Third = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: {
          channelId: priv.id,
          userId: member.id,
          protocolVersion: 1,
          generation: currentGen,
          completedAt: null,
        },
      });
      // PRIVATE read is restored by the channel_members row alone (project membership stayed).
      await stand.prisma.channelMember.create({
        data: { channelId: priv.id, userId: member.id, role: ChannelRole.MEMBER },
      });
      await workerV2.service.execute(v1Third.id);
      expect(fake.calls.map((c) => c.identity)).toEqual([
        `v2:${member.id}:${currentGen.toString()}`,
      ]);
      expect((await workerV2.repository.findById(v1Third.id))?.completedAt).not.toBeNull();

      // Completed `v1Third` did NOT rotate and access was re-granted by raw insert above: a NEW
      // removal of PRIVATE must create a NEW pending revocation row for the SAME generation.
      const privRevCountBefore = await stand.prisma.voiceRevocation.count({
        where: { channelId: priv.id, userId: member.id },
      });
      await channelsService.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);
      const pendingPriv = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: {
          channelId: priv.id,
          userId: member.id,
          protocolVersion: 2,
          generation: currentGen,
          completedAt: null,
        },
      });
      expect(pendingPriv.id).not.toBe(v1Third.id);
      expect(
        await stand.prisma.voiceRevocation.count({
          where: { channelId: priv.id, userId: member.id },
        }),
      ).toBe(privRevCountBefore + 1);

      // Now project removal covers BOTH `pub` (fresh v2) and `priv` (dedups against pendingPriv).
      const ws = app.get(WorkspaceService, { strict: false });
      await ws.removeProjectMember(slug, 'WEB', DEFAULT_AUTHOR_ID, member.id);
      expect(
        await stand.prisma.voiceRevocation.count({
          where: { channelId: priv.id, userId: member.id, completedAt: null },
        }),
      ).toBe(1);
      const pendingV2 = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: {
          channelId: pub.id,
          userId: member.id,
          protocolVersion: 2,
          generation: 1n,
          completedAt: null,
        },
      });
      await ws.addProjectMember(slug, 'WEB', DEFAULT_AUTHOR_ID, member.id);
      // API rolled back to legacy: the new permitted token for `pub` carries BARE identity.
      const rolledBackToken = await legacyVoice.issueToken(slug, pub.id, member, member.sessionId);
      expect((await verifier.verify(rolledBackToken.token)).sub).toBe(member.id);

      fake.calls.length = 0;
      await workerV2.service.execute(pendingPriv.id);
      await workerV2.service.execute(pendingV2.id);
      expect((await workerV2.repository.findById(pendingPriv.id))?.completedAt).not.toBeNull();
      expect((await workerV2.repository.findById(pendingV2.id))?.completedAt).not.toBeNull();
      // `priv` access stayed denied (addProjectMember does not restore PRIVATE membership): bare
      // identity on `priv` removed. `pub` access was restored (addProjectMember): bare untouched.
      const privRoomIdentities = fake.calls
        .filter((c) => c.room === `int-test:ch_${priv.id}`)
        .map((c) => c.identity);
      expect(privRoomIdentities).toEqual([`v2:${member.id}:${currentGen.toString()}`, member.id]);
      const pubRoomIdentities = fake.calls
        .filter((c) => c.room === `int-test:ch_${pub.id}`)
        .map((c) => c.identity);
      expect(pubRoomIdentities).toEqual([`v2:${member.id}:1`]);
    },
  );

  it(
    'mini-load and racing removals: full channel set in one transaction and exactly one operation per generation',
    { timeout: caseTimeout(2) },
    async () => {
      const { slug, workspace, project, priv, member, ownerId } = await fixture();
      const extras = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          stand.prisma.channel.create({
            data: {
              workspaceId: workspace.id,
              projectId: project.id,
              type: ChannelType.PUBLIC,
              name: `extra-${String(i)}`,
              createdById: ownerId,
            },
          }),
        ),
      );
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      await ws.removeMember(slug, DEFAULT_AUTHOR_ID, member.id);

      const allChannels = await stand.prisma.channel.findMany({
        where: { workspaceId: workspace.id },
      });
      expect(allChannels.length).toBe(9);
      const revs = await stand.prisma.voiceRevocation.findMany({ where: { userId: member.id } });
      expect(revs).toHaveLength(allChannels.length);
      expect(new Set(revs.map((r) => r.channelId))).toEqual(new Set(allChannels.map((c) => c.id)));
      for (const channel of extras) expect(revs.some((r) => r.channelId === channel.id)).toBe(true);
      expect(new Set(revs.map((r) => r.jobId)).size).toBe(revs.length);
      expect(
        await stand.prisma.outbox.count({
          where: { id: { in: revs.map((r) => r.jobId) }, type: 'voice.access_revoke_requested' },
        }),
      ).toBe(allChannels.length);

      // Real SQL keyset pagination of the partial pending index (small page size on 9 rows).
      const page1 = await harness().repository.listPendingBefore(new Date(Date.now() + 10_000), 3);
      expect(page1).toHaveLength(3);
      const last = page1.at(-1)!;
      const page2 = await harness().repository.listPendingBefore(new Date(Date.now() + 10_000), 3, {
        createdAt: last.createdAt,
        id: last.id,
      });
      expect(page2.map((r) => r.id)).toHaveLength(3);
      expect(page2.map((r) => r.id)).not.toEqual(expect.arrayContaining(page1.map((r) => r.id)));

      const second = await createUser('second', member.id.slice(0, 8));
      await stand.prisma.projectMember.create({
        data: { projectId: project.id, userId: second.id, role: ProjectRole.MEMBER },
      });
      await stand.prisma.channelMember.create({
        data: { channelId: priv.id, userId: second.id, role: ChannelRole.MEMBER },
      });
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      const results = await Promise.allSettled([
        channels.removeMember(slug, priv.id, ownerId, second.id),
        channels.removeMember(slug, priv.id, ownerId, second.id),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        await stand.prisma.voiceRevocation.count({
          where: { channelId: priv.id, userId: second.id },
        }),
      ).toBe(1);
    },
  );

  async function assertOneToOneWithOutbox(userId: string, expectedChannelCount: number) {
    const revs = await stand.prisma.voiceRevocation.findMany({ where: { userId } });
    expect(revs).toHaveLength(expectedChannelCount);
    expect(new Set(revs.map((r) => r.channelId)).size).toBe(expectedChannelCount);
    const linkedOutboxIds = revs.map((r) => r.jobId);
    expect(new Set(linkedOutboxIds).size).toBe(expectedChannelCount);
    const linkedOutbox = await stand.prisma.outbox.findMany({
      where: { id: { in: linkedOutboxIds } },
    });
    expect(linkedOutbox.map((row) => row.id).sort()).toEqual([...linkedOutboxIds].sort());
    // Global invariant: no orphan voice outbox rows and no revocation rows without outbox.
    const totalVoiceOutbox = await stand.prisma.outbox.count({
      where: { type: 'voice.access_revoke_requested' },
    });
    expect(totalVoiceOutbox).toBe(await stand.prisma.voiceRevocation.count());
    return revs;
  }

  it(
    'dedup: PRIVATE remove → project remove and PRIVATE remove → workspace remove never conflict (no rotate)',
    { timeout: caseTimeout(2) },
    async () => {
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      const h = harness();

      // Narrow → project removal.
      const a = await fixture();
      await channels.removeMember(a.slug, a.priv.id, DEFAULT_AUTHOR_ID, a.member.id);
      expect(
        await stand.prisma.voiceRevocation.count({
          where: { channelId: a.priv.id, userId: a.member.id },
        }),
      ).toBe(1);
      await ws.removeProjectMember(a.slug, 'WEB', DEFAULT_AUTHOR_ID, a.member.id);
      expect(
        await stand.prisma.voiceRevocation.count({
          where: { channelId: a.priv.id, userId: a.member.id },
        }),
      ).toBe(1);
      const revsA = await assertOneToOneWithOutbox(a.member.id, 2);
      expect(
        await stand.prisma.projectMember.findUnique({
          where: { projectId_userId: { projectId: a.project.id, userId: a.member.id } },
        }),
      ).toBeNull();

      // Narrow → workspace removal (separate user/fixture so outbox count is isolated per test —
      // count scoped to this user here: filter outbox by jobIds and assert no extra rows below).
      const allVoiceOutboxCountBeforeB = await stand.prisma.outbox.count({
        where: { type: 'voice.access_revoke_requested' },
      });
      expect(allVoiceOutboxCountBeforeB).toBe(2);

      const b = await fixture();
      await channels.removeMember(b.slug, b.priv.id, DEFAULT_AUTHOR_ID, b.member.id);
      await ws.removeMember(b.slug, DEFAULT_AUTHOR_ID, b.member.id);
      const revsB = await stand.prisma.voiceRevocation.findMany({ where: { userId: b.member.id } });
      const allChannelsB = await stand.prisma.channel.findMany({
        where: { workspaceId: b.workspace.id },
      });
      expect(revsB.map((r) => r.channelId).sort()).toEqual(allChannelsB.map((c) => c.id).sort());
      expect(revsB.filter((r) => r.channelId === b.priv.id)).toHaveLength(1);
      expect(
        await stand.prisma.outbox.count({ where: { type: 'voice.access_revoke_requested' } }),
      ).toBe(2 + allChannelsB.length);

      // Existing pending rows still execute and complete via worker service.
      for (const rev of [...revsA, ...revsB]) await h.service.execute(rev.id);
      expect(
        (await stand.prisma.voiceRevocation.findMany({ where: { completedAt: null } })).length,
      ).toBe(0);
    },
  );

  it(
    'dedup: GROUP leave → workspace remove, project remove → workspace remove, leaveProject → workspace remove',
    { timeout: caseTimeout(3) },
    async () => {
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });

      const a = await fixture();
      await channels.leaveChannel(WorkspaceSlug.parse(a.slug), a.group.id, a.member.id);
      await ws.removeMember(a.slug, DEFAULT_AUTHOR_ID, a.member.id);
      const groupRevsA = await stand.prisma.voiceRevocation.count({
        where: { channelId: a.group.id, userId: a.member.id },
      });
      expect(groupRevsA).toBe(1);
      const channelsA = await stand.prisma.channel.count({
        where: { workspaceId: a.workspace.id },
      });
      await assertOneToOneWithOutbox(a.member.id, channelsA);

      const b = await fixture();
      await ws.removeProjectMember(b.slug, 'WEB', DEFAULT_AUTHOR_ID, b.member.id);
      await ws.removeMember(b.slug, DEFAULT_AUTHOR_ID, b.member.id);
      expect(
        await stand.prisma.voiceRevocation.count({
          where: { channelId: b.pub.id, userId: b.member.id },
        }),
      ).toBe(1);
      expect(
        await stand.prisma.voiceRevocation.count({
          where: { channelId: b.priv.id, userId: b.member.id },
        }),
      ).toBe(1);
      const channelsB = await stand.prisma.channel.count({
        where: { workspaceId: b.workspace.id },
      });
      await assertOneToOneWithOutbox(b.member.id, channelsB);
      expect(
        await stand.prisma.outbox.count({ where: { type: 'voice.access_revoke_requested' } }),
      ).toBe(channelsA + channelsB);
    },
  );

  it(
    'dedup PENDING narrow revoke on leaveProject/wider removal keeps 1 row + 1 outbox per channel',
    { timeout: caseTimeout(2) },
    async () => {
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      const fake = fakeLiveKit();
      const h = harness('generation', fake);

      const a = await fixture();
      await channels.removeMember(a.slug, a.priv.id, DEFAULT_AUTHOR_ID, a.member.id);
      // Wider project removal while the narrow revocation is still PENDING: shares its row.
      await ws.leaveProject(a.slug, 'WEB', a.member.id);
      const revsA = await assertOneToOneWithOutbox(a.member.id, 2);
      expect(revsA.map((r) => r.channelId).sort()).toEqual([a.priv.id, a.pub.id].sort());
      expect(revsA.every((r) => r.completedAt === null)).toBe(true);

      // Existing pending row is what the worker completes; no second row was queued for `priv`.
      await h.relay.relay();
      const worker = startBullWorker((j) => h.processor.process(j));
      await waitFor(async () => {
        const pending = await stand.prisma.voiceRevocation.count({
          where: { userId: a.member.id, completedAt: null },
        });
        if (pending !== 0) throw new Error('Pending revocations not completed yet');
      });
      await worker.close();
      await assertOneToOneWithOutbox(a.member.id, 2);
      expect(fake.calls.some((c) => c.room === `int-test:ch_${a.priv.id}`)).toBe(true);
      expect(fake.calls.some((c) => c.room === `int-test:ch_${a.pub.id}`)).toBe(true);

      const b = await fixture();
      await channels.removeMember(b.slug, b.priv.id, DEFAULT_AUTHOR_ID, b.member.id);
      await ws.leaveProject(b.slug, 'WEB', b.member.id);
      expect(
        await stand.prisma.voiceRevocation.count({
          where: { channelId: b.priv.id, userId: b.member.id },
        }),
      ).toBe(1);
    },
  );

  /**
   * Two removals of one user at once. The wide one always succeeds; the channel one too, or it comes
   * second and finds the member gone (404).
   */
  async function narrowAndWide(narrow: Promise<unknown>, wide: Promise<unknown>) {
    const [narrowResult, wideResult] = await Promise.allSettled([narrow, wide]);
    if (wideResult.status === 'rejected') throw wideResult.reason;
    if (narrowResult.status === 'fulfilled') return;
    const reason: unknown = narrowResult.reason;
    if (!(reason instanceof HttpException)) throw reason;
    expect(reason.getStatus()).toBe(404);
    expect(reason.getResponse()).toMatchObject({ code: 'channel.member_not_found' });
  }

  it(
    'parallel DIFFERENT removal paths all commit without P2002 and revocations execute',
    { timeout: caseTimeout(3) },
    async () => {
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      const fake = fakeLiveKit();
      const h = harness('generation', fake);

      // Pair 1: channel remove vs project remove (distinct row sets + shared channel/state locks).
      const a = await fixture();
      await narrowAndWide(
        channels.removeMember(a.slug, a.priv.id, DEFAULT_AUTHOR_ID, a.member.id),
        ws.removeProjectMember(a.slug, 'WEB', DEFAULT_AUTHOR_ID, a.member.id),
      );
      await assertOneToOneWithOutbox(a.member.id, 2);

      // Pair 2: channel remove vs workspace remove.
      const b = await fixture();
      await narrowAndWide(
        channels.removeMember(b.slug, b.priv.id, DEFAULT_AUTHOR_ID, b.member.id),
        ws.removeMember(b.slug, DEFAULT_AUTHOR_ID, b.member.id),
      );
      const channelsB = await stand.prisma.channel.count({
        where: { workspaceId: b.workspace.id },
      });
      await assertOneToOneWithOutbox(b.member.id, channelsB);

      // Pair 3: project self-leave vs channel remove by admin.
      const c = await fixture();
      await narrowAndWide(
        channels.removeMember(c.slug, c.priv.id, DEFAULT_AUTHOR_ID, c.member.id),
        ws.leaveProject(c.slug, 'WEB', c.member.id),
      );
      await assertOneToOneWithOutbox(c.member.id, 2);

      // Relay and real BullMQ worker execute every deduplicated revocation to completion.
      await h.relay.relay();
      startBullWorker((j) => h.processor.process(j));
      await waitFor(async () => {
        const remaining = await stand.prisma.voiceRevocation.count({
          where: { completedAt: null },
        });
        if (remaining !== 0) throw new Error(`${String(remaining)} revocations still pending`);
      });
      const roomsRevoked = new Set(fake.calls.map((call) => call.room));
      for (const ch of [a.pub.id, a.priv.id, b.priv.id, c.pub.id]) {
        expect(roomsRevoked.has(`int-test:ch_${ch}`)).toBe(true);
      }
    },
  );

  it(
    'concurrent direct record transactions serialize on state FOR UPDATE and dedup committed rows',
    { timeout: caseTimeout(2) },
    async () => {
      const { pub, priv, member } = await fixture();
      const h = harness();
      const firstInserted = deferred();
      const releaseFirst = deferred();

      const tx1 = stand.prisma.$transaction(
        async (tx) => {
          await h.service.record(tx, { channelIds: [pub.id, priv.id], userId: member.id });
          firstInserted.resolve();
          await releaseFirst.promise;
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      await firstInserted.promise;
      let secondSettled = false;
      const tx2 = stand.prisma
        .$transaction(
          async (tx) => h.service.record(tx, { channelIds: [priv.id, pub.id], userId: member.id }),
          { timeout: LOCK_HOLD_TIMEOUT_MS },
        )
        .finally(() => {
          secondSettled = true;
        });

      try {
        // Second transaction is blocked on voice_access_states FOR UPDATE (real Postgres lock wait).
        await waitFor(async () => {
          if ((await lockWaiters()) === 0) {
            throw new Error('Second record transaction is not waiting on state lock yet');
          }
        });
        expect(secondSettled).toBe(false);

        releaseFirst.resolve();
        await Promise.all([tx1, tx2]);
      } finally {
        releaseFirst.resolve();
        await Promise.allSettled([tx1, tx2]);
      }

      expect(secondSettled).toBe(true);
      expect(await stand.prisma.voiceRevocation.count()).toBe(2);
      expect(
        await stand.prisma.outbox.count({ where: { type: 'voice.access_revoke_requested' } }),
      ).toBe(2);
      await assertOneToOneWithOutbox(member.id, 2);
    },
  );

  it(
    'v2 legacy bare removal: removed when access NOT restored, preserved when re-added + legacy token',
    { timeout: caseTimeout(2) },
    async () => {
      const live = new Set<string>();
      const fake = fakeLiveKit();
      fake.setHandler((_, identity) => {
        live.delete(identity);
        return Promise.resolve();
      });
      const h = harness('generation', fake);

      // Case 1: user removed and access NOT restored → BOTH generation and legacy bare are removed.
      const a = await fixture();
      await stand.apps[0]!.get(ChannelsService, { strict: false }).removeMember(
        a.slug,
        a.priv.id,
        DEFAULT_AUTHOR_ID,
        a.member.id,
      );
      // Old pre-v2 bare session still connected in fake LiveKit:
      live.add(a.member.id);
      const revA = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: a.priv.id, userId: a.member.id },
      });
      await h.service.execute(revA.id);
      expect(live.has(a.member.id)).toBe(false);
      expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${a.member.id}:1`, a.member.id]);

      // Case 2: pending v2 → re-add → legacy bare token → execute v2 keeps the new bare call.
      fake.calls.length = 0;
      const b = await fixture();
      await stand.apps[0]!.get(ChannelsService, { strict: false }).removeMember(
        b.slug,
        b.priv.id,
        DEFAULT_AUTHOR_ID,
        b.member.id,
      );
      const revB = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: b.priv.id, userId: b.member.id },
      });
      // Re-add via real PRIVATE invite acceptance (rotates state to gen 2) and rollback API to legacy.
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      await stand.prisma.channelInvite.create({
        data: {
          channelId: b.priv.id,
          recipientId: b.member.id,
          createdById: DEFAULT_AUTHOR_ID,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      const invite = await stand.prisma.channelInvite.findFirstOrThrow({
        where: { channelId: b.priv.id, recipientId: b.member.id },
      });
      await channels.acceptInvite(b.slug, b.priv.id, invite.id, b.member.id);
      const legacyJwt = await legacyVoiceService().issueToken(
        b.slug,
        b.priv.id,
        b.member,
        b.member.sessionId,
      );
      const baseConfig = stand.apps[0]!.get(ConfigService<Env>);
      const claims = await new TokenVerifier(
        baseConfig.getOrThrow('LIVEKIT_API_KEY', { infer: true }),
        baseConfig.getOrThrow('LIVEKIT_API_SECRET', { infer: true }),
      ).verify(legacyJwt.token);
      expect(claims.sub).toBe(b.member.id);
      // Participant joins with the new bare token BEFORE late v2 retry executes:
      live.add(b.member.id);

      await h.service.execute(revB.id);
      expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${b.member.id}:1`]);
      expect(fake.calls.map((c) => c.identity)).not.toContain(b.member.id);
      expect(live.has(b.member.id)).toBe(true);
      expect((await h.repository.findById(revB.id))?.completedAt).not.toBeNull();
    },
  );

  it(
    'bare-removal TOCTOU A: a token request of the removed user during the bare RPC gets 404 without waiting',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, priv, member } = await fixture();
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      await channels.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });

      const rpcEntered = deferred();
      const releaseRpc = deferred();
      const fake = fakeLiveKit();
      fake.setHandler(async (_room, identity) => {
        if (identity === member.id) {
          rpcEntered.resolve();
          await releaseRpc.promise;
        }
      });
      const h = harness('generation', fake);
      const toJwt = vi.spyOn(AccessToken.prototype, 'toJwt');

      const execution = h.service.execute(rev.id);
      await rpcEntered.promise;

      try {
        // Refused before the voice state lock: queueing there would hold the channel row too.
        const error: unknown = await legacyVoiceService()
          .issueToken(slug, priv.id, member, member.sessionId)
          .then(
            () => undefined,
            (reason: unknown) => reason,
          );
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(404);
        expect((await h.repository.findById(rev.id))?.completedAt).toBeNull();

        releaseRpc.resolve();
        await execution;
        // Bare identity removed only once, while user had no access; token never signed.
        expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${member.id}:1`, member.id]);
        expect(toJwt).not.toHaveBeenCalled();
      } finally {
        releaseRpc.resolve();
        await Promise.allSettled([execution]);
      }
    },
  );

  it.each(['legacy', 'generation'] as const)(
    '%s: while LiveKit hangs, others send, mark read and join in that channel',
    { timeout: caseTimeout(2) },
    async (protocol) => {
      const { slug, priv, project, member, peer, ownerId } = await fixture();
      const app = stand.apps[0]!;
      const channels = app.get(ChannelsService, { strict: false });
      const chanRepo = app.get(ChannelsRepository, { strict: false });
      await stand.prisma.projectMember.create({
        data: { projectId: project.id, userId: peer.id, role: ProjectRole.MEMBER },
      });
      const invite = await stand.prisma.channelInvite.create({
        data: {
          channelId: priv.id,
          recipientId: peer.id,
          createdById: ownerId,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      const rpcEntered = deferred();
      const releaseRpc = deferred();
      const fake = fakeLiveKit();
      fake.setHandler(async (_room, identity) => {
        if (identity !== member.id) return;
        rpcEntered.resolve();
        await releaseRpc.promise;
      });
      const h = harness(protocol, fake);
      await chanRepo.removeMember(slug, priv.id, ownerId, member.id, (tx, ids) =>
        h.service.record(tx, { channelIds: ids, userId: member.id }),
      );
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      const execution = h.service.execute(rev.id);
      await rpcEntered.promise;

      try {
        // Each of these would wait for the worker, and fail on Prisma's 5 s transaction limit, if
        // the channel row or a membership row were locked during the RPC.
        await app
          .get(MessagesService, { strict: false })
          .create(priv.id, ownerId, randomUUID(), 'sent while LiveKit hangs');
        const read = await app
          .get(ReadStateService, { strict: false })
          .markRead(priv.id, ownerId, '1');
        expect(read.lastReadSeq).toBe('1');
        await channels.acceptInvite(slug, priv.id, invite.id, peer.id);
        expect(await stand.prisma.message.count({ where: { channelId: priv.id } })).toBe(1);
        // The RPC is still running: none of the above waited for it.
        expect((await h.repository.findById(rev.id))?.completedAt).toBeNull();

        releaseRpc.resolve();
        await expect(execution).resolves.toBe('completed');
        expect((await h.repository.findById(rev.id))?.completedAt).not.toBeNull();
      } finally {
        releaseRpc.resolve();
        await Promise.allSettled([execution]);
      }
    },
  );

  it(
    'access granted during the bare RPC without touching the voice state: the token waits and outlives the cutoff',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, priv, member } = await fixture();
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      await channels.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });

      const rpcEntered = deferred();
      const releaseRpc = deferred();
      const fake = fakeLiveKit();
      fake.setHandler(async (_room, identity) => {
        if (identity !== member.id) return;
        rpcEntered.resolve();
        await releaseRpc.promise;
      });
      const h = harness('generation', fake);
      const toJwt = vi.spyOn(AccessToken.prototype, 'toJwt');
      const execution = h.service.execute(rev.id);
      const tasks: Promise<unknown>[] = [execution];
      try {
        await rpcEntered.promise;
        // The worker locks no membership, so this commits at once.
        await stand.prisma.channelMember.create({
          data: { channelId: priv.id, userId: member.id, role: ChannelRole.MEMBER },
        });
        const token = legacyVoiceService().issueToken(slug, priv.id, member, member.sessionId);
        tasks.push(token);
        await waitFor(async () => {
          if ((await lockWaiters()) === 0) {
            throw new Error('Token signing is not waiting on the voice state yet');
          }
        });
        expect(toJwt).not.toHaveBeenCalled();

        releaseRpc.resolve();
        await execution;
        const claims = await tokenVerifier().verify((await token).token);
        const bare = fake.calls.find((c) => c.identity === member.id)!;
        expect(claims.sub).toBe(member.id);
        expect(BigInt(claims.nbf!)).toBeGreaterThanOrEqual(bare.revokeTokenTs!);
      } finally {
        releaseRpc.resolve();
        await Promise.allSettled(tasks);
      }
    },
  );

  it(
    'voice off: removals record nothing, open rows wait untouched and finish once voice is on',
    { timeout: caseTimeout(2) },
    async () => {
      const { slug, priv, member, ownerId } = await fixture();
      const chanRepo = stand.apps[0]!.get(ChannelsRepository, { strict: false });
      const fake = fakeLiveKit();
      const on = harness('legacy', fake);
      const off = harness('legacy', fake, on.queue, 'off');
      const remove = (h: typeof on) =>
        chanRepo.removeMember(slug, priv.id, ownerId, member.id, (tx, ids) =>
          h.service.record(tx, { channelIds: ids, userId: member.id }),
        );

      // Removed while voice was on; voice is switched off before the worker got to the row.
      await remove(on);
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      await on.relay.relay();
      const offWorker = startBullWorker((j) => off.processor.process(j));
      await waitFor(async () => {
        if ((await on.queue.getJobState(rev.jobId)) !== 'completed') {
          throw new Error('The job has not been skipped yet');
        }
      });
      await offWorker.close();
      await backdateRevs();
      expect(await off.processor.recover()).toEqual({ examined: 0, retried: 0, added: 0 });
      expect(fake.calls).toHaveLength(0);
      expect((await on.repository.findById(rev.id))?.completedAt).toBeNull();

      // Still off: re-added (the generation moves on) and removed again, which records nothing.
      await stand.prisma.$transaction(async (tx) => {
        await tx.channelMember.create({
          data: { channelId: priv.id, userId: member.id, role: ChannelRole.MEMBER },
        });
        await off.service.rotate(tx, { channelIds: [priv.id], userId: member.id });
      });
      expect((await on.repository.findState(priv.id, member.id))?.generation).toBe(2n);
      const outboxBefore = await stand.prisma.outbox.count();
      expect(await remove(off)).toBe('removed');
      expect(await stand.prisma.voiceRevocation.count()).toBe(1);
      expect(await stand.prisma.outbox.count()).toBe(outboxBefore);

      // On again: the sweep finishes the old row, and the user without access loses the session.
      expect(await on.processor.recover()).toMatchObject({ examined: 1, retried: 1 });
      startBullWorker((j) => on.processor.process(j));
      await waitCompleted(on.repository, rev.id);
      expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${member.id}:1`, member.id]);
    },
  );

  it(
    'config rollback generation → legacy: a removal still ends the running v2 call',
    { timeout: caseTimeout(1) },
    async () => {
      const { slug, priv, member, ownerId } = await fixture();
      // The call started while the api signed generation identities.
      const token = await stand.apps[0]!.get(VoiceService, { strict: false }).issueToken(
        slug,
        priv.id,
        member,
        member.sessionId,
      );
      const claims = await tokenVerifier().verify(token.token);
      expect(claims.sub).toBe(`v2:${member.id}:1`);
      const { live, fake } = liveTrackingFake();
      live.add(claims.sub!);

      // Api and worker are back on `legacy`; nobody rotated since, so the row has the generation of
      // the call.
      const h = harness('legacy', fake);
      await stand.apps[0]!.get(ChannelsRepository, { strict: false }).removeMember(
        slug,
        priv.id,
        ownerId,
        member.id,
        (tx, ids) => h.service.record(tx, { channelIds: ids, userId: member.id }),
      );
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      expect(rev).toMatchObject({ protocolVersion: 1, generation: 1n });
      await expect(h.service.execute(rev.id)).resolves.toBe('completed');

      expect(live.size).toBe(0);
      const ended = fake.calls.find((c) => c.identity === claims.sub);
      expect(ended?.revokeTokenTs).toBeGreaterThan(BigInt(claims.nbf!));
    },
  );

  it(
    'workspace removal against an invite acceptance of the same user: no deadlock error reaches either',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, priv, project, peer, ownerId } = await fixture();
      const app = stand.apps[0]!;
      await stand.prisma.projectMember.create({
        data: { projectId: project.id, userId: peer.id, role: ProjectRole.MEMBER },
      });
      const invite = await stand.prisma.channelInvite.create({
        data: {
          channelId: priv.id,
          recipientId: peer.id,
          createdById: ownerId,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      // The removal stops with the membership locked, before it inserts the missing voice states.
      const states = app.get(VoiceRevocationRepository, { strict: false });
      const lockStates = states.lockStatesForRecord.bind(states);
      const beforeStates = deferred();
      const releaseRemoval = deferred();
      vi.spyOn(states, 'lockStatesForRecord').mockImplementationOnce(async (...args) => {
        beforeStates.resolve();
        await releaseRemoval.promise;
        return lockStates(...args);
      });

      const removal = app
        .get(WorkspaceService, { strict: false })
        .removeMember(slug, ownerId, peer.id);
      const tasks: Promise<unknown>[] = [removal];
      try {
        await beforeStates.promise;
        // The acceptance locks the channel row and waits for the membership.
        const acceptance = app
          .get(ChannelsService, { strict: false })
          .acceptInvite(slug, priv.id, invite.id, peer.id)
          .then(
            () => undefined,
            (reason: unknown) => reason,
          );
        tasks.push(acceptance);
        await waitFor(async () => {
          if ((await lockWaiters()) === 0) throw new Error('The acceptance is not waiting yet');
        });
        // Now the insert needs the channel row: a cycle. Postgres ends one side, which runs again.
        releaseRemoval.resolve();
        await expect(removal).resolves.toBeUndefined();
        // Which side Postgres ends is its choice. If it is the removal, the acceptance commits first
        // and the repeated removal takes the new membership away; otherwise the acceptance is refused.
        const error = await acceptance;
        if (error !== undefined) {
          expect(error).toBeInstanceOf(HttpException);
          expect((error as HttpException).getStatus()).toBe(404);
          expect((error as HttpException).getResponse()).toMatchObject({
            code: 'invite.not_found',
          });
        }
        expect(
          await stand.prisma.channelMember.count({
            where: { channelId: priv.id, userId: peer.id },
          }),
        ).toBe(0);
      } finally {
        releaseRemoval.resolve();
        await Promise.allSettled(tasks);
      }
    },
  );

  it(
    'workspace removal leaves out the DM and GROUP channels of other people',
    { timeout: caseTimeout(1) },
    async () => {
      const { slug, workspace, pub, priv, group, dm, member, peer, ownerId } = await fixture();
      await stand.prisma.channel.create({
        data: {
          workspaceId: workspace.id,
          type: ChannelType.DM,
          createdById: ownerId,
          dmKey: `${workspace.id}:${[ownerId, peer.id].sort().join(':')}`,
          members: {
            create: [
              { userId: ownerId, role: ChannelRole.MEMBER },
              { userId: peer.id, role: ChannelRole.MEMBER },
            ],
          },
        },
      });
      await stand.apps[0]!.get(WorkspaceService, { strict: false }).removeMember(
        slug,
        DEFAULT_AUTHOR_ID,
        member.id,
      );
      const revs = await stand.prisma.voiceRevocation.findMany({ where: { userId: member.id } });
      expect(revs.map((r) => r.channelId).sort()).toEqual(
        [pub.id, priv.id, group.id, dm.id].sort(),
      );
      await assertOneToOneWithOutbox(member.id, 4);
    },
  );

  it(
    'workspace removal covers a GROUP the user left through an old api, which recorded nothing',
    { timeout: caseTimeout(1) },
    async () => {
      const { slug, pub, priv, group, dm, member } = await fixture();
      // The backfill or a token created the state; the old api only deleted the membership.
      await stand.prisma.voiceAccessState.create({
        data: { channelId: group.id, userId: member.id },
      });
      await stand.prisma.channelMember.delete({
        where: { channelId_userId: { channelId: group.id, userId: member.id } },
      });
      await stand.apps[0]!.get(WorkspaceService, { strict: false }).removeMember(
        slug,
        DEFAULT_AUTHOR_ID,
        member.id,
      );
      const revs = await stand.prisma.voiceRevocation.findMany({ where: { userId: member.id } });
      expect(revs.map((r) => r.channelId).sort()).toEqual(
        [pub.id, priv.id, group.id, dm.id].sort(),
      );
      await assertOneToOneWithOutbox(member.id, 4);
    },
  );

  it(
    'bare-removal TOCTOU B: legacy token holds locks first → worker bare removal waits, then skips bare',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, priv, member } = await fixture();
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      await channels.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      // Restore PRIVATE access (re-add via old-style raw channel_members row without rotate is fine:
      // worker's locked canReadChannelFacts must still detect access restored).
      await stand.prisma.channelMember.create({
        data: { channelId: priv.id, userId: member.id, role: ChannelRole.MEMBER },
      });

      const originalToJwt = AccessToken.prototype.toJwt;
      const signingEntered = deferred();
      const releaseToken = deferred();
      vi.spyOn(AccessToken.prototype, 'toJwt').mockImplementation(function (this: AccessToken) {
        signingEntered.resolve();
        return releaseToken.promise.then(() => originalToJwt.call(this));
      });

      const tokenPromise = legacyVoiceService().issueToken(slug, priv.id, member, member.sessionId);
      await signingEntered.promise;

      const fake = fakeLiveKit();
      const h = harness('generation', fake);
      let execSettled = false;
      const execution = h.service.execute(rev.id).finally(() => {
        execSettled = true;
      });

      try {
        // Generation RPC runs outside locks immediately; bare removal then queues on state lock.
        await waitFor(async () => {
          if ((await lockWaiters()) === 0) {
            throw new Error('Bare removal is not waiting on token locks yet');
          }
        });
        expect(execSettled).toBe(false);
        expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${member.id}:1`]);

        releaseToken.resolve();
        const tokenResponse = await tokenPromise;
        await execution;

        const baseConfig = stand.apps[0]!.get(ConfigService<Env>);
        const claims = await new TokenVerifier(
          baseConfig.getOrThrow('LIVEKIT_API_KEY', { infer: true }),
          baseConfig.getOrThrow('LIVEKIT_API_SECRET', { infer: true }),
        ).verify(tokenResponse.token);
        expect(claims.sub).toBe(member.id);
        // Worker re-read locked facts and saw read access: never issued bare removal.
        expect(fake.calls.map((c) => c.identity)).toEqual([`v2:${member.id}:1`]);
        expect((await h.repository.findById(rev.id))?.completedAt).not.toBeNull();
      } finally {
        releaseToken.resolve();
        await Promise.allSettled([tokenPromise, execution]);
      }
    },
  );

  function tokenVerifier() {
    const config = stand.apps[0]!.get(ConfigService<Env>);
    return new TokenVerifier(
      config.getOrThrow('LIVEKIT_API_KEY', { infer: true }),
      config.getOrThrow('LIVEKIT_API_SECRET', { infer: true }),
    );
  }

  /** Fake LiveKit also tracks which identities are currently connected per room. */
  function liveTrackingFake() {
    const live = new Set<string>();
    const fake = fakeLiveKit();
    fake.setHandler((_room, identity) => {
      live.delete(identity);
      return Promise.resolve();
    });
    return { live, fake };
  }

  it(
    'completed revoke + old-style PRIVATE re-add WITHOUT rotate → new removal creates new pending row and worker revokes it',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, priv, member } = await fixture();
      const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
      const { live, fake } = liveTrackingFake();
      const h = harness('generation', fake);

      // 1. First removal and completed revocation of generation 1.
      await channels.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);
      const first = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      await h.service.execute(first.id);
      expect((await h.repository.findById(first.id))?.completedAt).not.toBeNull();

      // 2. Old API re-add WITHOUT rotate: restores channel_members directly, generation stays 1.
      await stand.prisma.channelMember.create({
        data: { channelId: priv.id, userId: member.id, role: ChannelRole.MEMBER },
      });
      const state = await stand.prisma.voiceAccessState.findUniqueOrThrow({
        where: { channelId_userId: { channelId: priv.id, userId: member.id } },
      });
      expect(state.generation).toBe(1n);

      // User gets a new permitted bare token and joins with it (bare identity session).
      const rejoinToken = await legacyVoiceService().issueToken(
        slug,
        priv.id,
        member,
        member.sessionId,
      );
      const rejoinClaims = await tokenVerifier().verify(rejoinToken.token);
      expect(rejoinClaims.sub).toBe(member.id);
      live.add(member.id);

      // 3. Second removal (same generation number 1!): MUST create a new pending revocation + outbox.
      await channels.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);
      const allRows = await stand.prisma.voiceRevocation.findMany({
        where: { channelId: priv.id, userId: member.id },
      });
      expect(allRows).toHaveLength(2);
      expect(allRows.every((r) => r.generation === 1n)).toBe(true);
      const pendingRows = allRows.filter((r) => r.completedAt === null);
      expect(pendingRows).toHaveLength(1);
      const second = pendingRows[0]!;
      expect(second.id).not.toBe(first.id);
      expect(second.jobId).not.toBe(first.jobId);
      expect(await stand.prisma.outbox.count({ where: { id: second.jobId } })).toBe(1);

      // 4. Real relay + real BullMQ worker executes the new operation and completes the session.
      await h.relay.relay();
      const worker = startBullWorker((j) => h.processor.process(j));
      await waitCompleted(h.repository, second.id);
      await worker.close();

      expect(live.has(member.id)).toBe(false);
      const privIdentities = fake.calls
        .filter((c) => c.room === `int-test:ch_${priv.id}` && c.revokeTokenTs !== undefined)
        .map((c) => c.identity);
      // Two bare removals in total (first and second session), plus two generation removals.
      expect(privIdentities.filter((id) => id === member.id)).toHaveLength(2);
      const bareCalls = fake.calls.filter(
        (c) => c.room === `int-test:ch_${priv.id}` && c.identity === member.id,
      );
      const secondCutoff = bareCalls.at(-1)!.revokeTokenTs!;
      expect(BigInt(rejoinClaims.nbf!)).toBeLessThan(secondCutoff);
    },
  );

  it(
    'completed revoke + old-style PUBLIC re-add WITHOUT rotate → new project removal creates fresh revoke and worker revokes it',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, pub, project, member, ownerId } = await fixture();
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      const { live, fake } = liveTrackingFake();
      const h = harness('generation', fake);

      await ws.removeProjectMember(slug, 'WEB', ownerId, member.id);
      const first = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: pub.id, userId: member.id },
      });
      await h.service.execute(first.id);
      expect((await h.repository.findById(first.id))?.completedAt).not.toBeNull();

      // Old API re-add WITHOUT rotate: project_members restored directly, state stays generation 1.
      await stand.prisma.projectMember.create({
        data: { projectId: project.id, userId: member.id, role: ProjectRole.MEMBER },
      });
      expect(
        (
          await stand.prisma.voiceAccessState.findUniqueOrThrow({
            where: { channelId_userId: { channelId: pub.id, userId: member.id } },
          })
        ).generation,
      ).toBe(1n);

      const rejoinToken = await legacyVoiceService().issueToken(
        slug,
        pub.id,
        member,
        member.sessionId,
      );
      const rejoinClaims = await tokenVerifier().verify(rejoinToken.token);
      live.add(member.id);

      await ws.removeProjectMember(slug, 'WEB', ownerId, member.id);
      const rows = await stand.prisma.voiceRevocation.findMany({
        where: { channelId: pub.id, userId: member.id },
      });
      expect(rows).toHaveLength(2);
      const pending = rows.filter((r) => r.completedAt === null);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.id).not.toBe(first.id);
      expect(pending[0]!.jobId).not.toBe(first.jobId);

      await h.relay.relay();
      const worker = startBullWorker((j) => h.processor.process(j));
      await waitCompleted(h.repository, pending[0]!.id);
      await worker.close();

      expect(live.has(member.id)).toBe(false);
      const bareCalls = fake.calls.filter(
        (c) => c.room === `int-test:ch_${pub.id}` && c.identity === member.id,
      );
      expect(bareCalls).toHaveLength(2);
      expect(BigInt(rejoinClaims.nbf!)).toBeLessThan(bareCalls.at(-1)!.revokeTokenTs!);
    },
  );

  it(
    'completed revoke + old-style workspace rejoin WITHOUT rotate → new removal re-revokes retained DM/GROUP',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, workspace, dm, group, member, ownerId } = await fixture();
      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      const { fake } = liveTrackingFake();
      const h = harness('generation', fake);

      await ws.removeMember(slug, ownerId, member.id);
      // Complete every revocation of the first workspace removal through real worker.
      await h.relay.relay();
      const w1 = startBullWorker((j) => h.processor.process(j));
      await waitFor(async () => {
        if ((await stand.prisma.voiceRevocation.count({ where: { completedAt: null } })) > 0) {
          throw new Error('First removal revocations still pending');
        }
      });
      await w1.close();

      // Old-style workspace rejoin WITHOUT rotate: workspace_members restored, DM/GROUP cm survived.
      await stand.prisma.workspaceMember.create({
        data: { workspaceId: workspace.id, userId: member.id, role: WsRole.MEMBER },
      });
      for (const id of [dm.id, group.id]) {
        const st = await stand.prisma.voiceAccessState.findUniqueOrThrow({
          where: { channelId_userId: { channelId: id, userId: member.id } },
        });
        expect(st.generation).toBe(1n);
      }

      const dmToken = await legacyVoiceService().issueToken(slug, dm.id, member, member.sessionId);
      expect((await tokenVerifier().verify(dmToken.token)).sub).toBe(member.id);

      // Second workspace removal: new pending revocations for DM and GROUP of same generation 1.
      await ws.removeMember(slug, ownerId, member.id);
      for (const id of [dm.id, group.id]) {
        const rows = await stand.prisma.voiceRevocation.findMany({
          where: { channelId: id, userId: member.id },
        });
        expect(rows).toHaveLength(2);
        expect(rows.filter((r) => r.completedAt === null)).toHaveLength(1);
      }

      fake.calls.length = 0;
      await h.relay.relay();
      const w2 = startBullWorker((j) => h.processor.process(j));
      await waitFor(async () => {
        if ((await stand.prisma.voiceRevocation.count({ where: { completedAt: null } })) > 0) {
          throw new Error('Second removal revocations still pending');
        }
      });
      await w2.close();
      const roomsCalled = new Set(fake.calls.map((c) => c.room));
      expect(roomsCalled.has(`int-test:ch_${dm.id}`)).toBe(true);
      expect(roomsCalled.has(`int-test:ch_${group.id}`)).toBe(true);
    },
  );

  it(
    'bare cutoff wait holds locks until cutoff+margin: old token nbf < cutoff, post-RPC re-add + legacy token nbf >= cutoff',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, pub, member, ownerId } = await fixture();
      // Old permitted bare token issued BEFORE removal: must be covered by cutoff (nbf < cutoff).
      const oldToken = await legacyVoiceService().issueToken(
        slug,
        pub.id,
        member,
        member.sessionId,
      );
      const oldClaims = await tokenVerifier().verify(oldToken.token);

      const ws = stand.apps[0]!.get(WorkspaceService, { strict: false });
      await ws.removeProjectMember(slug, 'WEB', ownerId, member.id);
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: pub.id, userId: member.id },
      });

      // Align DB clock to just (~50 ms) after a whole second boundary, so without cutoff wait the
      // RPC release + immediate re-add + token signing would all land inside the SAME second S
      // (newNbf = S < cutoff = S+1) and fail `newNbf >= cutoff` deterministically.
      await stand.prisma.$executeRaw`
        SELECT pg_sleep(
          GREATEST(
            0.0,
            (1.0 - (extract(epoch FROM clock_timestamp()) - floor(extract(epoch FROM clock_timestamp())))) + 0.05
          )
        )
      `;

      const rpcEntered = deferred();
      const releaseRpc = deferred();
      const fake = fakeLiveKit();
      fake.setHandler(async (_room, identity) => {
        if (identity === member.id) {
          rpcEntered.resolve();
          await releaseRpc.promise;
        }
      });
      const h = harness('generation', fake);

      const execution = h.service.execute(rev.id);
      await rpcEntered.promise;

      let readdSettled = false;
      const tasks: Promise<unknown>[] = [execution];
      try {
        // While worker is paused inside bare RPC holding locks, prove we are early in second S.
        const [fracRow] = await stand.prisma.$queryRaw<{ frac: number }[]>`
          SELECT (extract(epoch FROM clock_timestamp()) - floor(extract(epoch FROM clock_timestamp())))::float8 AS frac
        `;
        if (fracRow === undefined) throw new Error('No clock fraction row');
        expect(fracRow.frac).toBeLessThan(0.5);

        const readdAndToken = ws
          .addProjectMember(slug, 'WEB', ownerId, member.id)
          .then(() => legacyVoiceService().issueToken(slug, pub.id, member, member.sessionId))
          .finally(() => {
            readdSettled = true;
          });
        tasks.push(readdAndToken);

        // Prove the queued re-add actually waits on Postgres locks before releasing the RPC.
        await waitFor(async () => {
          if ((await lockWaiters()) === 0) {
            throw new Error('Re-add is not waiting on worker locks yet');
          }
        });
        expect(readdSettled).toBe(false);

        releaseRpc.resolve();
        const [rowAfterExec, tokenResponse] = await Promise.all([
          execution.then(() =>
            stand.prisma.voiceRevocation.findUniqueOrThrow({ where: { id: rev.id } }),
          ),
          readdAndToken,
        ]);

        const bareCall = fake.calls.find((c) => c.identity === member.id)!;
        const cutoff = bareCall.revokeTokenTs!;
        const newClaims = await tokenVerifier().verify(tokenResponse.token);
        expect(newClaims.sub).toBe(member.id);

        // Required invariant: old token covered by cutoff, new post-lock token NOT revoked.
        expect(BigInt(oldClaims.nbf!)).toBeLessThan(cutoff);
        expect(BigInt(newClaims.nbf!)).toBeGreaterThanOrEqual(cutoff);
        // completed_at is written inside the same tx AFTER the cutoff wait, never before boundary.
        expect(
          BigInt(Math.floor(rowAfterExec.completedAt!.getTime() / 1000)),
        ).toBeGreaterThanOrEqual(cutoff);
      } finally {
        releaseRpc.resolve();
        await Promise.allSettled(tasks);
      }
    },
  );

  it(
    'v1 race (Blocker review 3): temporary access then real removal deduped against pending still forces bare RPC under lock',
    { timeout: caseTimeout(3) },
    async () => {
      const { slug, priv, member } = await fixture();
      const app = stand.apps[0]!;
      const channels = app.get(ChannelsService, { strict: false });
      const chanRepo = app.get(ChannelsRepository, { strict: false });
      const access = app.get(AccessService, { strict: false });
      const fake = fakeLiveKit();
      const legacyH = harness('legacy', fake);
      const workerH = harness('generation', fake);

      // 1. A v1 revocation row (protocol_version = 1, generation 1) is pending after a removal.
      await chanRepo.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id, async (tx, ids) => {
        await legacyH.service.record(tx, { channelIds: ids, userId: member.id });
      });
      const rev1 = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: priv.id, userId: member.id },
      });
      expect(rev1.protocolVersion).toBe(1);
      expect(rev1.generation).toBe(1n);
      expect(rev1.completedAt).toBeNull();

      // 2. Old API temporarily restores access WITHOUT rotate: external assertCanRead now succeeds.
      await stand.prisma.channelMember.create({
        data: { channelId: priv.id, userId: member.id, role: ChannelRole.MEMBER },
      });
      await expect(access.assertCanRead({ id: member.id }, priv.id)).resolves.toBeDefined();
      const stateBefore = await workerH.repository.findState(priv.id, member.id);
      expect(stateBefore?.generation).toBe(1n);

      // 3. Pause worker immediately BEFORE it acquires locks inside withLockedBareRevocation.
      const originalWrapper = workerH.repository.withLockedBareRevocation.bind(workerH.repository);
      const reachedBeforeLock = deferred();
      const releaseBeforeLock = deferred();
      vi.spyOn(workerH.repository, 'withLockedBareRevocation').mockImplementationOnce(
        async (...args: Parameters<typeof originalWrapper>) => {
          reachedBeforeLock.resolve();
          await releaseBeforeLock.promise;
          return originalWrapper(...args);
        },
      );

      const execution = workerH.service.execute(rev1.id);
      await reachedBeforeLock.promise;

      try {
        // 4. Real new-API removal runs now and dedups against the single still-pending row.
        await channels.removeMember(slug, priv.id, DEFAULT_AUTHOR_ID, member.id);
        expect(
          await stand.prisma.channelMember.findFirst({
            where: { channelId: priv.id, userId: member.id },
          }),
        ).toBeNull();
        expect(
          await stand.prisma.voiceRevocation.count({
            where: { channelId: priv.id, userId: member.id },
          }),
        ).toBe(1);
        expect((await workerH.repository.findById(rev1.id))?.completedAt).toBeNull();

        // 5. Release worker to locks AFTER the new removal committed: locked facts deny read and
        //    generation is unchanged → worker MUST execute bare RPC, not skip on stale pre-read.
        releaseBeforeLock.resolve();
        await expect(execution).resolves.toBe('completed');
      } finally {
        releaseBeforeLock.resolve();
        await Promise.allSettled([execution]);
      }

      expect((await workerH.repository.findById(rev1.id))?.completedAt).not.toBeNull();
      const bareRpcs = fake.calls.filter(
        (c) => c.room === `int-test:ch_${priv.id}` && c.identity === member.id,
      );
      // Old buggy code passed skipBare=true after stale assertCanRead: bareRpcs would be 0.
      expect(bareRpcs).toHaveLength(1);
      expect(typeof bareRpcs[0]?.revokeTokenTs).toBe('bigint');
    },
  );

  it.each([
    { protocol: 'legacy', rejoined: false },
    { protocol: 'legacy', rejoined: true },
    { protocol: 'generation', rejoined: false },
    { protocol: 'generation', rejoined: true },
  ] as const)(
    '$protocol: a sign-out everywhere ends the call; joined anew: $rejoined (UL-565)',
    { timeout: caseTimeout(1) },
    async ({ protocol, rejoined }) => {
      const { slug, pub, member } = await fixture();
      const voice =
        protocol === 'legacy'
          ? legacyVoiceService()
          : stand.apps[0]!.get(VoiceService, { strict: false });
      const identity = async () => {
        const { token } = await voice.issueToken(slug, pub.id, member, member.sessionId);
        return (await tokenVerifier().verify(token)).sub;
      };
      const generation = (n: string) => `v2:${member.id}:${n}`;
      expect(await identity()).toBe(protocol === 'legacy' ? member.id : generation('1'));

      const fake = fakeLiveKit();
      const h = harness(protocol, fake);
      await stand.prisma.$transaction(async (tx) => {
        await h.service.recordEverywhere(tx, member.id);
        await h.service.rotateEverywhere(tx, member.id);
      });
      const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
        where: { channelId: pub.id, userId: member.id },
      });
      expect(rev).toMatchObject({ generation: 1n, forced: true });
      // The person signs in again and joins before the late job runs.
      if (rejoined) {
        expect(await identity()).toBe(protocol === 'legacy' ? member.id : generation('2'));
      }

      await expect(h.service.execute(rev.id)).resolves.toBe('completed');

      // They may read the channel all along. A new call of `generation` is `v2:<user>:2`, never named.
      expect(fake.calls.map((call) => call.identity)).toEqual([generation('1'), member.id]);
    },
  );

  it.each(['legacy', 'generation'] as const)(
    '%s: a session revoked while signing waits for the user gets no token (UL-565)',
    { timeout: caseTimeout(1) },
    async (protocol) => {
      const { slug, pub, member, ownerId } = await fixture();
      const voice =
        protocol === 'legacy'
          ? legacyVoiceService()
          : stand.apps[0]!.get(VoiceService, { strict: false });
      const toJwt = vi.spyOn(AccessToken.prototype, 'toJwt');
      const refused = () =>
        voice.issueToken(slug, pub.id, member, member.sessionId).then(
          () => undefined,
          (error: unknown) => error,
        );

      let attempt: Promise<unknown> | undefined;
      try {
        await stand.prisma.$transaction(
          async (tx) => {
            const [holder] = await tx.$queryRaw<{ pid: number }[]>`
              SELECT pg_backend_pid() AS pid FROM users WHERE id = ${member.id}::uuid
              FOR NO KEY UPDATE`;
            attempt = refused();
            await waitFor(async () => {
              if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
                throw new Error('Token signing does not wait for the user row yet');
              }
            });
            await tx.session.update({
              where: { id: member.sessionId },
              data: { revokedAt: new Date() },
            });
          },
          { timeout: LOCK_HOLD_TIMEOUT_MS },
        );
        expect(await attempt).toMatchObject({ status: 401 });
      } finally {
        await attempt;
      }
      // The same answer when the session had ended before the request got that far.
      expect(await refused()).toMatchObject({ status: 401 });
      // A live session of another person is no session of theirs.
      const foreign = await createSession(ownerId);
      await expect(voice.issueToken(slug, pub.id, member, foreign)).rejects.toMatchObject({
        status: 401,
      });
      expect(toJwt).not.toHaveBeenCalled();

      const sessionId = await createSession(member.id);
      await expect(voice.issueToken(slug, pub.id, member, sessionId)).resolves.toBeDefined();
    },
  );

  it('a sign-out makes a pending revocation of the same generation forced', async () => {
    const { pub, member } = await fixture();
    const h = harness('legacy');
    const target = { channelIds: [pub.id], userId: member.id };
    await stand.prisma.$transaction((tx) => h.service.record(tx, target));
    await stand.prisma.$transaction((tx) => h.service.recordEverywhere(tx, member.id));

    expect(
      await stand.prisma.voiceRevocation.findMany({ where: { userId: member.id } }),
    ).toMatchObject([{ channelId: pub.id, forced: true, completedAt: null }]);
  });

  it('a job that read the row before a sign-out made it forced still ends the call', async () => {
    const { pub, member } = await fixture();
    const fake = fakeLiveKit();
    const h = harness('legacy', fake);
    const target = { channelIds: [pub.id], userId: member.id };
    await stand.prisma.$transaction((tx) => h.service.record(tx, target));
    const { id } = await stand.prisma.voiceRevocation.findFirstOrThrow({
      where: { userId: member.id },
    });
    // The generation step runs between the first read of the row and the state lock.
    fake.setHandler(async (_room, identity) => {
      if (identity === member.id) return;
      await stand.prisma.$transaction((tx) => h.service.recordEverywhere(tx, member.id));
    });

    await expect(h.service.execute(id)).resolves.toBe('completed');

    expect(fake.calls.map((call) => call.identity)).toEqual([`v2:${member.id}:1`, member.id]);
  });

  it('a second copy of a job does not end the call joined after the first completed', async () => {
    const { slug, pub, member } = await fixture();
    const fake = fakeLiveKit();
    const h = harness('legacy', fake);
    // Signing a token writes the voice state that the sign-out goes by.
    await legacyVoiceService().issueToken(slug, pub.id, member, member.sessionId);
    await stand.prisma.$transaction((tx) => h.service.recordEverywhere(tx, member.id));
    const { id } = await stand.prisma.voiceRevocation.findFirstOrThrow({
      where: { userId: member.id },
    });
    // Inside the first copy, between its read of the row and the state lock, another one finishes.
    let nested = false;
    fake.setHandler(async (_room, identity) => {
      if (identity === member.id || nested) return;
      nested = true;
      await h.service.execute(id);
    });

    await h.service.execute(id);

    expect(fake.calls.map((call) => call.identity)).toEqual([
      `v2:${member.id}:1`,
      `v2:${member.id}:1`,
      member.id,
    ]);
  });

  const voiceOf = (protocol: 'legacy' | 'generation') =>
    protocol === 'legacy'
      ? legacyVoiceService()
      : stand.apps[0]!.get(VoiceService, { strict: false });

  async function identityOf(jwt: { token: string }) {
    return (await tokenVerifier().verify(jwt.token)).sub;
  }

  /** Ends a session as the api does, with its calls (UL-1098). */
  function endSession(userId: string, sessionId: string, h: ReturnType<typeof harness>) {
    return stand.apps[0]!.get(SessionRepository, { strict: false }).revokeOwned(
      sessionId,
      userId,
      new Date(),
      (tx, ids) => h.service.recordSessions(tx, userId, ids),
    );
  }

  const revocationsOf = (userId: string) =>
    stand.prisma.voiceRevocation.findMany({ where: { userId }, orderBy: { generation: 'asc' } });

  it.each(['legacy', 'generation'] as const)(
    '%s: ending the session that is in the call ends the call (UL-1098)',
    { timeout: caseTimeout(1) },
    async (protocol) => {
      const { slug, pub, priv, member } = await fixture();
      const voice = voiceOf(protocol);
      const other = await createSession(member.id);
      await voice.issueToken(slug, pub.id, member, member.sessionId);
      // The session that stays is in a call of its own elsewhere.
      await voice.issueToken(slug, priv.id, member, other);

      const fake = fakeLiveKit();
      const h = harness(protocol, fake);
      await endSession(member.id, member.sessionId, h);

      const rows = await revocationsOf(member.id);
      expect(rows).toMatchObject([
        { channelId: pub.id, generation: 1n, forced: false, completedAt: null },
      ]);
      expect(
        await stand.prisma.outbox.count({ where: { id: rows[0]!.jobId, processedAt: null } }),
      ).toBe(1);
      await expect(h.service.execute(rows[0]!.id)).resolves.toBe('completed');
      expect(fake.calls.map(({ room, identity }) => ({ room, identity }))).toEqual([
        { room: `int-test:ch_${pub.id}`, identity: `v2:${member.id}:1` },
        { room: `int-test:ch_${pub.id}`, identity: member.id },
      ]);

      // Ended twice: nothing more is recorded.
      await endSession(member.id, member.sessionId, h);
      expect(await revocationsOf(member.id)).toHaveLength(1);
    },
  );

  it.each(['legacy', 'generation'] as const)(
    '%s: in one room from two devices, the call of the session that stays goes on (UL-1098)',
    { timeout: caseTimeout(1) },
    async (protocol) => {
      const { slug, pub, member } = await fixture();
      const voice = voiceOf(protocol);
      const current = await createSession(member.id);
      await voice.issueToken(slug, pub.id, member, member.sessionId);
      const kept = await identityOf(await voice.issueToken(slug, pub.id, member, current));
      expect(kept).toBe(protocol === 'legacy' ? member.id : `v2:${member.id}:2`);

      const fake = fakeLiveKit();
      if (protocol === 'legacy') fake.live.generation = '2';
      const h = harness(protocol, fake);
      await endSession(member.id, member.sessionId, h);

      // The one row is the replaced call of the first device: nothing names the second one.
      const rows = await revocationsOf(member.id);
      expect(rows).toMatchObject([{ generation: 1n, forced: false }]);
      if (protocol === 'legacy') {
        // Watched until the tokens of the ended session have expired, then done; never removed.
        await expect(h.service.execute(rows[0]!.id)).resolves.toMatchObject({ seen: 'PA_1' });
        expect((await revocationsOf(member.id))[0]!.completedAt).toBeNull();
      }
      await expect(
        h.service.execute(rows[0]!.id, watchedFor(VOICE_WATCH_EXPIRED_MS)),
      ).resolves.toBe('completed');
      expect(new Set(fake.calls.map((call) => call.identity))).toEqual(
        new Set([`v2:${member.id}:1`]),
      );
      expect(kept).not.toBe(`v2:${member.id}:1`);
      // Asked again, the session that stays keeps its identity.
      expect(await identityOf(await voice.issueToken(slug, pub.id, member, current))).toBe(kept);
    },
  );

  it.each(['legacy', 'generation'] as const)(
    '%s: a late and repeated job leaves alone the call joined since in a live session (UL-1098)',
    { timeout: caseTimeout(1) },
    async (protocol) => {
      const { slug, pub, member } = await fixture();
      const voice = voiceOf(protocol);
      const fake = fakeLiveKit();
      const h = harness(protocol, fake);
      await voice.issueToken(slug, pub.id, member, member.sessionId);
      await endSession(member.id, member.sessionId, h);

      const joined = await voice.issueToken(slug, pub.id, member, await createSession(member.id));
      expect(await identityOf(joined)).toBe(
        protocol === 'legacy' ? member.id : `v2:${member.id}:2`,
      );

      // The new token shares the pending row of the same generation.
      const rows = await revocationsOf(member.id);
      expect(rows).toMatchObject([{ generation: 1n }]);
      if (protocol === 'legacy') fake.live.generation = '2';
      await expect(
        h.service.execute(rows[0]!.id, watchedFor(VOICE_WATCH_EXPIRED_MS)),
      ).resolves.toBe('completed');
      await expect(h.service.execute(rows[0]!.id)).resolves.toBe('skipped');
      expect(fake.calls.map((call) => call.identity)).toEqual([`v2:${member.id}:1`]);
    },
  );

  it.each(['legacy', 'generation'] as const)(
    '%s: a session that ends while its token is being signed takes the token with it (UL-1098)',
    { timeout: caseTimeout(2) },
    async (protocol) => {
      const { slug, pub, member } = await fixture();
      const voice = voiceOf(protocol);
      const signing = deferred();
      const release = deferred();
      const original = AccessToken.prototype.toJwt;
      vi.spyOn(AccessToken.prototype, 'toJwt').mockImplementationOnce(async function (
        this: AccessToken,
      ) {
        signing.resolve();
        await release.promise;
        return original.call(this);
      });
      const h = harness(protocol);
      const token = voice.issueToken(slug, pub.id, member, member.sessionId);
      let ending: Promise<unknown> | undefined;
      try {
        await signing.promise;
        ending = endSession(member.id, member.sessionId, h);
        // The end waits for the user's row, which the signing transaction share-locks.
        await waitFor(async () => {
          if ((await lockWaiters()) === 0) throw new Error('The end does not wait yet');
        });
        expect(await revocationsOf(member.id)).toEqual([]);
      } finally {
        release.resolve();
        await Promise.allSettled([token, ending]);
      }

      await expect(token).resolves.toBeDefined();
      expect(await revocationsOf(member.id)).toMatchObject([{ generation: 1n }]);
      await expect(voice.issueToken(slug, pub.id, member, member.sessionId)).rejects.toMatchObject({
        status: 401,
      });
    },
  );

  it('legacy: who is connected decides, not who asked for a token last (UL-1098)', async () => {
    const { slug, pub, priv, member } = await fixture();
    const voice = voiceOf('legacy');
    const other = await createSession(member.id);
    const fake = fakeLiveKit();
    const h = harness('legacy', fake);
    // In one channel the ended session is in the call and the one that stays only asked for a token;
    // in the other channel it is the other way round.
    await voice.issueToken(slug, pub.id, member, other);
    await voice.issueToken(slug, pub.id, member, member.sessionId);
    await voice.issueToken(slug, priv.id, member, member.sessionId);
    await voice.issueToken(slug, priv.id, member, other);
    for (const { id } of await revocationsOf(member.id)) await h.service.execute(id);
    fake.calls.length = 0;

    await endSession(member.id, other, h);

    const open = (await revocationsOf(member.id)).filter((row) => row.completedAt === null);
    expect(open).toMatchObject([
      { channelId: pub.id, generation: 1n, sessionId: other },
      { channelId: priv.id, generation: 2n, sessionId: other },
    ]);
    fake.live.generation = '1';
    await expect(h.service.execute(open[0]!.id)).resolves.toBe('completed');
    await expect(h.service.execute(open[1]!.id)).resolves.toMatchObject({ seen: 'PA_1' });
    expect(fake.calls.filter((call) => call.identity === member.id)).toMatchObject([
      { room: `int-test:ch_${pub.id}` },
    ]);
  });

  it.each([
    ['deleted by the retention', true],
    ['live', false],
    ['unknown', false],
  ])('legacy: a session that is %s: the call ends %s (UL-1098)', async (kind, ends) => {
    const { slug, pub, member } = await fixture();
    const session = await createSession(member.id);
    await voiceOf('legacy').issueToken(slug, pub.id, member, session);
    const fake = fakeLiveKit();
    fake.live.generation = '1';
    const h = harness('legacy', fake);
    await stand.prisma.$transaction((tx) =>
      h.service.record(tx, { channelIds: [pub.id], userId: member.id }),
    );
    if (kind === 'unknown') {
      await stand.prisma.voiceAccessState.updateMany({ data: { sessionId: null } });
      await stand.prisma.voiceRevocation.updateMany({ data: { sessionId: null } });
    } else if (ends) {
      await stand.prisma.session.delete({ where: { id: session } });
    }

    const [row] = await revocationsOf(member.id);
    await expect(h.service.execute(row!.id)).resolves.toBe('completed');
    expect(fake.calls.some((call) => call.identity === member.id)).toBe(ends);
  });

  it('legacy: a replaced session that the retention deleted counts as ended (UL-1098)', async () => {
    const { slug, pub, member } = await fixture();
    const voice = voiceOf('legacy');
    const replaced = await createSession(member.id);
    await voice.issueToken(slug, pub.id, member, replaced);
    await voice.issueToken(slug, pub.id, member, member.sessionId);
    await stand.prisma.session.delete({ where: { id: replaced } });

    const fake = fakeLiveKit();
    fake.live.generation = '1';
    const [row] = await revocationsOf(member.id);
    await expect(harness('legacy', fake).service.execute(row!.id)).resolves.toBe('completed');
    expect(fake.calls.map((call) => call.identity)).toEqual([`v2:${member.id}:1`, member.id]);
  });

  it.each(['revoked', 'deleted'])(
    'legacy: an open revocation of an unknown session ends the call of the one that joined since and was %s (UL-1098)',
    async (how) => {
      const { slug, pub, member } = await fixture();
      const session = await createSession(member.id);
      const fake = fakeLiveKit();
      const h = harness('legacy', fake);
      await stand.prisma.$transaction((tx) =>
        h.service.record(tx, { channelIds: [pub.id], userId: member.id }),
      );
      await voiceOf('legacy').issueToken(slug, pub.id, member, session);
      await endSession(member.id, session, h);
      const rows = await revocationsOf(member.id);
      expect(rows).toMatchObject([{ generation: 1n, sessionId: null }]);
      if (how === 'deleted') await stand.prisma.session.delete({ where: { id: session } });

      fake.live.generation = '1';
      await expect(h.service.execute(rows[0]!.id)).resolves.toBe('completed');
      expect(fake.calls.map((call) => call.identity)).toContain(member.id);
    },
  );

  it('legacy: a live session that is away for a look may come back, though another got the last token (UL-1098)', async () => {
    const { slug, pub, member } = await fixture();
    const voice = voiceOf('legacy');
    const other = await createSession(member.id);
    await voice.issueToken(slug, pub.id, member, member.sessionId);
    await voice.issueToken(slug, pub.id, member, other);
    const fake = fakeLiveKit();
    const h = harness('legacy', fake);
    await endSession(member.id, other, h);
    const row = (await revocationsOf(member.id)).find(({ sessionId }) => sessionId === other);

    await expect(h.service.execute(row!.id)).resolves.toMatchObject({ seen: null });
    expect(fake.calls.map((call) => call.identity)).not.toContain(member.id);
    // Without a live session nobody is waited for.
    await stand.prisma.session.updateMany({
      where: { userId: member.id },
      data: { revokedAt: new Date() },
    });
    await expect(h.service.execute(row!.id)).resolves.toBe('completed');
    expect(fake.calls.map((call) => call.identity)).toContain(member.id);
  });

  // A legacy call may still be connected after the switch to `generation`: it is watched as well.
  it.each([
    ['removal', 'legacy'],
    ['sign-out', 'legacy'],
    ['removal', 'generation'],
  ] as const)(
    'a %s during a watch of a legacy call, under %s, ends the call by a job of its own, also when a look is under way (UL-1098)',
    { timeout: caseTimeout(2) },
    async (kind, protocol) => {
      const { slug, pub, member } = await fixture();
      const other = await createSession(member.id);
      await voiceOf('legacy').issueToken(slug, pub.id, member, member.sessionId);
      await voiceOf(protocol).issueToken(slug, pub.id, member, other);
      const fake = fakeLiveKit();
      const h = harness(protocol, fake);
      await endSession(member.id, other, h);
      fake.live.generation = '1';
      const row = (await revocationsOf(member.id)).find(({ sessionId }) => sessionId === other)!;
      expect(row.protocolVersion).toBe(protocol === 'legacy' ? 1 : 2);
      await stand.prisma.outbox.deleteMany({ where: { type: 'voice.access_revoke_requested' } });

      // The look holds the state lock and has read the access from before the removal.
      const removal: { done?: Promise<unknown> } = {};
      const { getParticipant } = fake.client;
      fake.client.getParticipant = async (room, identity) => {
        removal.done ??= stand.prisma.$transaction(async (tx) => {
          if (kind === 'sign-out') return h.service.recordEverywhere(tx, member.id);
          await tx.projectMember.deleteMany({ where: { userId: member.id } });
          await tx.workspaceMember.deleteMany({ where: { userId: member.id } });
          return h.service.record(tx, { channelIds: [pub.id], userId: member.id });
        });
        return getParticipant(room, identity);
      };
      await expect(h.service.execute(row.id)).resolves.toMatchObject({ seen: 'PA_1' });
      await removal.done;
      expect(fake.calls.map((call) => call.identity)).not.toContain(member.id);

      const jobs = await stand.prisma.outbox.findMany({
        where: { type: 'voice.access_revoke_requested' },
      });
      expect(jobs).toMatchObject([{ payload: { revocationId: row.id, once: true } }]);
      const look = { id: jobs[0]!.id, name: 'revoke', data: jobs[0]!.payload, attemptsMade: 0 };
      await expect(h.processor.process(look as unknown as Job)).resolves.toBe('completed');
      expect(fake.calls.filter((call) => call.identity === member.id)).toHaveLength(1);
      // The postponed job finds nothing left to do.
      await expect(h.service.execute(row.id)).resolves.toBe('skipped');
    },
  );

  it('two sessions that ask for a token at once get two generations (UL-1098)', async () => {
    const { slug, pub, member } = await fixture();
    const voice = voiceOf('generation');
    const second = await createSession(member.id);
    const tokens = await Promise.all(
      [member.sessionId, second].map((id) => voice.issueToken(slug, pub.id, member, id)),
    );
    expect((await Promise.all(tokens.map(identityOf))).sort()).toEqual([
      `v2:${member.id}:1`,
      `v2:${member.id}:2`,
    ]);
    expect(await revocationsOf(member.id)).toMatchObject([{ generation: 1n }]);
  });

  it('a call from before the session was stored is not guessed at (UL-1098)', async () => {
    const { slug, pub, member } = await fixture();
    const h = harness('generation');
    const voice = voiceOf('generation');
    await voice.issueToken(slug, pub.id, member, member.sessionId);
    await stand.prisma.voiceAccessState.updateMany({ data: { sessionId: null } });

    await endSession(member.id, member.sessionId, h);

    expect(await revocationsOf(member.id)).toEqual([]);
    // The next session to join takes the state over as it is.
    const next = await voice.issueToken(slug, pub.id, member, await createSession(member.id));
    expect(await identityOf(next)).toBe(`v2:${member.id}:1`);
  });
});
