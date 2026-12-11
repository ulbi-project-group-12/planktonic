// Voice room join tokens over the API (UL-441): who gets a token for a channel's LiveKit room.
import {
  HttpErrorResponse,
  VOICE_TOKEN_TTL_SECONDS,
  VoiceTokenResponseSchema,
} from '@app/contracts';
import { ConfigService } from '@nestjs/config';
import { TokenVerifier } from 'livekit-server-sdk';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/core/config/env.js';
import {
  ChannelRole,
  ChannelType,
  ProjectRole,
  WsRole,
} from '../../src/generated/prisma/client.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true, name: true },
  });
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
    expect(claims.sub).toBe(admin.id);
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
});
