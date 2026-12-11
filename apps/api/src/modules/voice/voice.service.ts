import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  VOICE_TOKEN_TTL_SECONDS,
  type VoiceTokenResponse,
  VoiceTokenResponseSchema,
  voiceRoomName,
} from '@app/contracts';
import { AccessToken, TrackSource, type VideoGrant } from 'livekit-server-sdk';
import { AccessService } from '../../core/access/access.service.js';
import type { Env } from '../../core/config/env.js';
import { apiError } from '../../core/errors/api-error.js';
import { VoiceRepository } from './voice.repository.js';

/**
 * Every grant of a join token, spelled out (UL-441): a participant joins exactly one room and may
 * publish only the microphone and a screen share (with its sound), never a camera. Everything not
 * named here stays off: no room admin or create/list/record rights, no hidden participant, no
 * data messages and no metadata changes. LiveKit treats a missing `canPublish`, `canSubscribe` or
 * `canPublishData` as allowed, which is why they are set here explicitly.
 */
export function voiceGrant(room: string): VideoGrant {
  return {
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
    canPublishSources: [
      TrackSource.MICROPHONE,
      TrackSource.SCREEN_SHARE,
      TrackSource.SCREEN_SHARE_AUDIO,
    ],
  };
}

/** The `exp` claim of a JWT this service has just signed, in seconds. */
function expiryOf(jwt: string): number {
  const payload = jwt.split('.')[1] ?? '';
  const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    exp?: unknown;
  };
  if (typeof exp !== 'number') throw new Error('LiveKit token has no exp claim');
  return exp;
}

/**
 * Join tokens of channel voice rooms (phase 15). Who may enter is decided here, by the same
 * `channel.read` rule as reading the channel (ADR-0002 §4); LiveKit only checks the signature, so
 * nobody gets a token for a room before that check passes.
 */
@Injectable()
export class VoiceService {
  constructor(
    private readonly access: AccessService,
    private readonly repository: VoiceRepository,
    private readonly config: ConfigService<Env>,
  ) {}

  async issueToken(
    slug: string,
    channelId: string,
    user: { id: string; name: string },
  ): Promise<VoiceTokenResponse> {
    const workspaceId = await this.repository.findWorkspaceIdBySlug(slug);
    // 404 for a channel the caller cannot read, as everywhere (ADR-0002 §0: no existence leak).
    // The last database read before signing: a removal committed before it is seen here, and one
    // committed after it revokes this token too (UL-442 cuts off at the end of its second).
    const channel = await this.access.assertCanRead(user, channelId);
    // An id minted under another workspace answers 404 under this slug, as GET channels/:id does.
    if (workspaceId !== channel.workspaceId) throw apiError(404, 'channel.not_found');
    // An archive keeps the history readable but closes the channel to anything new (ADR-0002 §5):
    // a call is new activity, like sending a message.
    if (channel.archivedAt !== null) throw apiError(403, 'voice.channel_archived');

    const url = this.config.get('LIVEKIT_URL', { infer: true });
    const apiKey = this.config.get('LIVEKIT_API_KEY', { infer: true });
    const apiSecret = this.config.get('LIVEKIT_API_SECRET', { infer: true });
    // Staging and prod share one LiveKit server, so every room name starts with this env prefix.
    const roomPrefix = this.config.get('LIVEKIT_ROOM_PREFIX', { infer: true });
    // Blank still means voice is off (defence in depth; ConfigService reads only the validated
    // env since UL-585).
    if (!url?.trim() || !apiKey?.trim() || !apiSecret?.trim() || !roomPrefix?.trim()) {
      throw apiError(503, 'voice.unavailable');
    }

    const room = voiceRoomName(roomPrefix, channel.id);
    const token = new AccessToken(apiKey, apiSecret, {
      // The user id: UL-442 removes a participant by it when they lose access to the channel.
      identity: user.id,
      name: user.name,
      // Seconds. Without it the SDK signs for 6 hours.
      ttl: VOICE_TOKEN_TTL_SECONDS,
    });
    token.addGrant(voiceGrant(room));
    // toJwt() stamps `nbf` with the signing time (the spec checks it): LiveKit's token revocation
    // refuses a token whose `nbf` is before the cutoff of a removal (UL-442), so it relies on it.
    // Async since SDK v2: without `await` the response would carry a Promise.
    const jwt = await token.toJwt();

    return VoiceTokenResponseSchema.parse({
      token: jwt,
      url,
      room,
      expiresAt: new Date(expiryOf(jwt) * 1000).toISOString(),
    });
  }
}
