// Voice room join tokens over the API (UL-441): who gets a token for a channel's LiveKit room.
import {
  HttpErrorResponse,
  VOICE_TOKEN_TTL_SECONDS,
  VoiceTokenResponseSchema,
} from '@app/contracts';
import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessToken, TokenVerifier } from 'livekit-server-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import type { Env } from '../../src/core/config/env.js';
import { ChannelsRepository } from '../../src/modules/channels/channels.repository.js';
import { ChannelsService } from '../../src/modules/channels/channels.service.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import { VoiceRevocationRepository } from '../../src/modules/voice/voice-revocation.repository.js';
import { VoiceRevocationService } from '../../src/modules/voice/voice-revocation.service.js';
import { VoiceRoomsService } from '../../src/modules/voice/voice-rooms.service.js';
import { VoiceRepository } from '../../src/modules/voice/voice.repository.js';
import { VoiceService } from '../../src/modules/voice/voice.service.js';
import {
  ChannelRole,
  ChannelType,
  ProjectRole,
  WsRole,
} from '../../src/generated/prisma/client.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Number of Postgres sessions currently waiting on a row/table lock (besides this query). */
async function lockWaiters(): Promise<number> {
  const [row] = await stand.prisma.$queryRaw<{ n: bigint }[]>`
    SELECT count(*)::bigint AS n FROM pg_stat_activity
    WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock'
  `;
  return Number(row?.n ?? 0);
}

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  const user = await stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true, name: true },
  });
  // A join token is signed for a live session (UL-565).
  const { id: sessionId } = await stand.prisma.session.create({
    data: {
      userId: user.id,
      refreshTokenHash: user.id,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
    select: { id: true },
  });
  return { ...user, sessionId };
}

/**
 * Workspace "team" with project WEB. `admin` and `member` belong to the project; only `admin` is
 * in the private channel. `wsOwner` owns the workspace but is in neither the project nor the
 * channel. `outsider` belongs to nothing.
 */
async function setup() {
  const admin = await createUser('admin');
  const member = await createUser('member');
  const wsOwner = await createUser('ws-owner');
  const outsider = await createUser('outsider');
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'Team',
      slug: 'team',
      members: {
        create: [
          { userId: wsOwner.id, role: WsRole.OWNER },
          { userId: admin.id, role: WsRole.MEMBER },
          { userId: member.id, role: WsRole.MEMBER },
        ],
      },
    },
    select: { id: true },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: {
        create: [
          { userId: admin.id, role: ProjectRole.MEMBER },
          { userId: member.id, role: ProjectRole.MEMBER },
        ],
      },
    },
    select: { id: true },
  });
  const channel = (type: ChannelType, name: string, archivedAt: Date | null = null) =>
    stand.prisma.channel.create({
      data: {
        workspaceId: workspace.id,
        projectId: project.id,
        type,
        name,
        archivedAt,
        createdById: admin.id,
        members: { create: { userId: admin.id, role: ChannelRole.ADMIN } },
      },
      select: { id: true },
    });
  return {
    admin,
    member,
    wsOwner,
    outsider,
    privateChannel: await channel(ChannelType.PRIVATE, 'secret'),
    publicChannel: await channel(ChannelType.PUBLIC, 'general'),
    archivedChannel: await channel(ChannelType.PRIVATE, 'old', new Date()),
  };
}

const tokenPath = (channelId: string, slug = 'team') =>
  `/workspaces/${slug}/channels/${channelId}/voice/token`;

async function requestToken(userId: string | null, path: string): Promise<Response> {
  const app = stand.apps[0]!;
  return fetch(`${await app.getUrl()}/api${path}`, {
    method: 'POST',
    headers: userId ? { authorization: await authorization(app, userId) } : {},
  });
}

/** Checks the signature with the api's configured pair, as the LiveKit server does. */
function verifier() {
  const config = stand.apps[0]!.get(ConfigService<Env, true>);
  return new TokenVerifier(
    config.get('LIVEKIT_API_KEY', { infer: true }),
    config.get('LIVEKIT_API_SECRET', { infer: true }),
  );
}

describe('POST /api/workspaces/:slug/channels/:channelId/voice/token (UL-441)', () => {
  it('refuses someone outside a private channel, even a project member, without revealing it', async () => {
    const { member, outsider, privateChannel } = await setup();

    for (const userId of [member.id, outsider.id]) {
      const response = await requestToken(userId, tokenPath(privateChannel.id));
      expect(response.status).toBe(404);
      expect(HttpErrorResponse.parse(await response.json()).code).toBe('channel.not_found');
    }
  });

  it('refuses the workspace owner who is not in the private channel: roles do not widen reading', async () => {
    const { wsOwner, privateChannel } = await setup();

    const response = await requestToken(wsOwner.id, tokenPath(privateChannel.id));
    expect(response.status).toBe(404);
  });

  it('issues a channel member a 10-minute token that opens only <env>:ch_<channelId>', async () => {
    const { admin, privateChannel } = await setup();

    const before = Math.floor(Date.now() / 1000);
    const response = await requestToken(admin.id, tokenPath(privateChannel.id.toUpperCase()));
    expect(response.status).toBe(200);
    const body = VoiceTokenResponseSchema.parse(await response.json());
    // vitest.integration.config.ts sets LIVEKIT_ROOM_PREFIX to int-test.
    const room = `int-test:ch_${privateChannel.id}`;
    expect(body.room).toBe(room);
    expect(body.url).toBe(process.env.LIVEKIT_URL);

    const claims = await verifier().verify(body.token);
    // vitest.integration.config.ts sets VOICE_ACCESS_PROTOCOL=generation; lazy state starts at 1.
    expect(claims.sub).toBe(`v2:${admin.id}:1`);
    expect(claims.name).toBe(admin.name);
    expect(claims.exp! - claims.nbf!).toBe(VOICE_TOKEN_TTL_SECONDS);
    expect(claims.exp).toBeGreaterThanOrEqual(before + VOICE_TOKEN_TTL_SECONDS);
    expect(new Date(body.expiresAt).getTime()).toBe(claims.exp! * 1000);
    // Exactly these grants: an added one (room admin, another room, ...) fails the test.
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
  });

  it('issues a project member a token for a public channel, for that channel only', async () => {
    const { member, privateChannel, publicChannel } = await setup();

    const response = await requestToken(member.id, tokenPath(publicChannel.id));
    expect(response.status).toBe(200);
    const claims = await verifier().verify(
      VoiceTokenResponseSchema.parse(await response.json()).token,
    );
    expect(claims.video?.room).toBe(`int-test:ch_${publicChannel.id}`);
    expect(claims.video?.room).not.toBe(`int-test:ch_${privateChannel.id}`);
  });

  it('refuses an archived channel with 403 (ADR-0002 §5), though its member may read it', async () => {
    const { admin, archivedChannel } = await setup();

    const response = await requestToken(admin.id, tokenPath(archivedChannel.id));
    expect(response.status).toBe(403);
    expect(HttpErrorResponse.parse(await response.json()).code).toBe('voice.channel_archived');
  });

  it('answers 404, not 403, to someone outside an archived private channel', async () => {
    const { member, outsider, archivedChannel } = await setup();

    for (const userId of [member.id, outsider.id]) {
      const response = await requestToken(userId, tokenPath(archivedChannel.id));
      expect(response.status).toBe(404);
      expect(HttpErrorResponse.parse(await response.json()).code).toBe('channel.not_found');
    }
  });

  it('answers 404 under another workspace slug and 401 without a session', async () => {
    const { admin, privateChannel } = await setup();
    await stand.prisma.workspace.create({ data: { name: 'Other', slug: 'other' } });

    expect((await requestToken(admin.id, tokenPath(privateChannel.id, 'other'))).status).toBe(404);
    expect((await requestToken(null, tokenPath(privateChannel.id))).status).toBe(401);
  });

  it('keeps identity stable within one membership and rotates it on PRIVATE re-accept after removal', async () => {
    const { admin, member, privateChannel } = await setup();
    await stand.prisma.channelMember.create({
      data: { channelId: privateChannel.id, userId: member.id, role: ChannelRole.MEMBER },
    });
    // One session throughout: another one of the same person gets a generation of its own (UL-1098).
    const headers = { authorization: await authorization(stand.apps[0]!, member.id) };
    const url = `${await stand.apps[0]!.getUrl()}/api${tokenPath(privateChannel.id)}`;
    const readSub = async () => {
      const response = await fetch(url, { method: 'POST', headers });
      expect(response.status).toBe(200);
      return (await verifier().verify(VoiceTokenResponseSchema.parse(await response.json()).token))
        .sub;
    };

    const first = await readSub();
    expect(first).toBe(`v2:${member.id}:1`);
    expect(await readSub()).toBe(first);

    // Remove from PRIVATE via the production service, then invite and accept again.
    const channels = stand.apps[0]!.get(ChannelsService, { strict: false });
    await channels.removeMember('team', privateChannel.id, admin.id, member.id);
    await stand.prisma.channelInvite.create({
      data: {
        channelId: privateChannel.id,
        recipientId: member.id,
        createdById: admin.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const invite = await stand.prisma.channelInvite.findFirstOrThrow({
      where: { channelId: privateChannel.id, recipientId: member.id },
    });
    await channels.acceptInvite('team', privateChannel.id, invite.id, member.id);

    const state = await stand.prisma.voiceAccessState.findUniqueOrThrow({
      where: { channelId_userId: { channelId: privateChannel.id, userId: member.id } },
    });
    expect(state.generation).toBe(2n);
    expect(await readSub()).toBe(`v2:${member.id}:2`);
  });

  it('signs bare identity in legacy protocol on the same database as a generation identity', async () => {
    const { admin, privateChannel } = await setup();
    const app = stand.apps[0]!;
    const config = app.get(ConfigService<Env>);
    expect(config.get('VOICE_ACCESS_PROTOCOL', { infer: true })).toBe('generation');
    const legacyConfig = {
      get: (name: string, opts?: unknown) =>
        name === 'VOICE_ACCESS_PROTOCOL' ? 'legacy' : config.get(name as keyof Env, opts as never),
    } as unknown as ConfigService<Env>;
    const legacyVoice = new VoiceService(
      app.get(AccessService, { strict: false }),
      app.get(VoiceRepository, { strict: false }),
      legacyConfig,
      app.get(VoiceRevocationService, { strict: false }),
    );

    const bare = await legacyVoice.issueToken('team', privateChannel.id, admin, admin.sessionId);
    const gen = await app
      .get(VoiceService, { strict: false })
      .issueToken('team', privateChannel.id, admin, admin.sessionId);
    expect((await verifier().verify(bare.token)).sub).toBe(admin.id);
    expect((await verifier().verify(gen.token)).sub).toBe(`v2:${admin.id}:1`);
  });

  it(
    'TOCTOU (removal first): token request waits on removal locks, then gets 404 without signing a JWT',
    { timeout: caseTimeout(3) },
    async () => {
      const { admin, member, privateChannel } = await setup();
      await stand.prisma.channelMember.create({
        data: { channelId: privateChannel.id, userId: member.id, role: ChannelRole.MEMBER },
      });
      const toJwt = vi.spyOn(AccessToken.prototype, 'toJwt');
      const app = stand.apps[0]!;
      const repo = app.get(ChannelsRepository, { strict: false });
      const revocations = app.get(VoiceRevocationService, { strict: false });
      const voice = app.get(VoiceService, { strict: false });

      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      let recorded!: () => void;
      const recordedInsideTx = new Promise<void>((resolve) => {
        recorded = resolve;
      });
      const removal = repo.removeMember(
        'team',
        privateChannel.id,
        admin.id,
        member.id,
        async (tx, ids) => {
          await revocations.record(tx, { channelIds: ids, userId: member.id });
          recorded();
          await barrier;
        },
      );

      try {
        // Removal has deleted channel_members, written voice state + revocation + outbox, and still
        // holds the channel FOR UPDATE and voice state FOR UPDATE locks. Signalled from inside the
        // transaction (uncommitted rows are invisible from other connections until COMMIT).
        await recordedInsideTx;

        let tokenSettled = false;
        const tokenAttempt = voice
          .issueToken('team', privateChannel.id, member, member.sessionId)
          .catch((error: unknown) => {
            tokenSettled = true;
            return error;
          });
        void tokenAttempt.then(() => {
          tokenSettled = true;
        });

        await waitFor(async () => {
          if ((await lockWaiters()) === 0) {
            throw new Error('Token transaction is not waiting on removal locks yet');
          }
        });
        expect(tokenSettled).toBe(false);

        release();
        expect(await removal).toBe('removed');
        const error = await tokenAttempt;
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(404);
        expect(toJwt).not.toHaveBeenCalled();
      } finally {
        release();
        await removal;
      }
    },
  );

  it(
    'TOCTOU (token first): removal waits for signing, and its fresh cutoff covers the issued token nbf',
    { timeout: caseTimeout(3) },
    async () => {
      const { admin, member, privateChannel } = await setup();
      await stand.prisma.channelMember.create({
        data: { channelId: privateChannel.id, userId: member.id, role: ChannelRole.MEMBER },
      });
      const app = stand.apps[0]!;
      const voice = app.get(VoiceService, { strict: false });
      const channels = app.get(ChannelsService, { strict: false });

      const originalToJwt = AccessToken.prototype.toJwt;
      let signing!: () => void;
      const entered = new Promise<void>((resolve) => {
        signing = resolve;
      });
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(AccessToken.prototype, 'toJwt').mockImplementation(function (this: AccessToken) {
        signing();
        return barrier.then(() => originalToJwt.call(this));
      });

      const tokenPromise = voice.issueToken('team', privateChannel.id, member, member.sessionId);
      await entered;
      try {
        let removalSettled = false;
        const removalPromise = channels
          .removeMember('team', privateChannel.id, admin.id, member.id)
          .then((value) => {
            removalSettled = true;
            return value;
          });
        void removalPromise.catch(() => {
          removalSettled = true;
        });

        await waitFor(async () => {
          if ((await lockWaiters()) === 0) {
            throw new Error('Removal is not waiting on the token transaction yet');
          }
        });
        expect(removalSettled).toBe(false);

        release();
        const tokenResponse = await tokenPromise;
        await removalPromise;

        const claims = await verifier().verify(tokenResponse.token);
        expect(claims.sub).toBe(`v2:${member.id}:1`);

        // Execute the committed revocation against a fake LiveKit RPC recorder: its fresh DB
        // cutoff is strictly after the token's nbf, so the issued token cannot be reused.
        const rev = await stand.prisma.voiceRevocation.findFirstOrThrow({
          where: { channelId: privateChannel.id, userId: member.id },
        });
        const calls: { identity: string; cutoff?: bigint }[] = [];
        const fakeRooms = new VoiceRoomsService({
          client: {
            removeParticipant: async (_room, identity, opts) => {
              calls.push({ identity, cutoff: opts?.revokeTokenTs });
              return Promise.resolve();
            },
            // The removed member may not read the channel, so nobody asks who is connected.
            getParticipant: () => Promise.reject(new Error('unexpected')),
            updateParticipant: () => Promise.reject(new Error('unexpected')),
          },
          roomPrefix: 'int-test',
        });
        const workerRevocations = new VoiceRevocationService(
          app.get(VoiceRevocationRepository, { strict: false }),
          app.get(OutboxService, { strict: false }),
          app.get(ConfigService, { strict: false }),
          fakeRooms,
          app.get(AccessService, { strict: false }),
        );
        await workerRevocations.execute(rev.id);

        const generationRpc = calls.find((call) => call.identity === `v2:${member.id}:1`);
        expect(generationRpc).toBeDefined();
        expect(generationRpc!.cutoff).toBeGreaterThan(BigInt(claims.nbf!));
        expect(
          (await stand.prisma.voiceRevocation.findUniqueOrThrow({ where: { id: rev.id } }))
            .completedAt,
        ).not.toBeNull();
      } finally {
        release();
        await tokenPromise.catch(() => undefined);
      }
    },
  );
});
