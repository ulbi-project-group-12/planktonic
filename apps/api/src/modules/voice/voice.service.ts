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
import {
  generationVoiceIdentity,
  legacyVoiceIdentity,
  VOICE_GENERATION_ATTRIBUTE,
} from './voice-identity.js';
import { VoiceRevocationService } from './voice-revocation.service.js';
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
 * Join tokens of channel voice rooms (phase 15, UL-767 ADR-0010). Who may enter is decided by the
 * same `channel.read` rule as reading the channel (`AccessService.canReadChannelFacts`, ADR-0002 §4),
 * re-checked on facts read under row locks that serialize with every membership removal; `toJwt()`
 * runs before those locks are released. Identity is bare user id in `legacy` protocol and
 * `v2:<userId>:<generation>` in `generation` protocol, where a generation is never shared by two
 * sessions (UL-1098).
 */
@Injectable()
export class VoiceService {
  constructor(
    private readonly access: AccessService,
    private readonly repository: VoiceRepository,
    private readonly config: ConfigService<Env>,
    private readonly revocations: VoiceRevocationService,
  ) {}

  async issueToken(
    slug: string,
    channelId: string,
    user: { id: string; name: string },
    sessionId: string,
  ): Promise<VoiceTokenResponse> {
    const protocol = this.config.get('VOICE_ACCESS_PROTOCOL', { infer: true });
    const url = this.config.get('LIVEKIT_URL', { infer: true });
    const apiKey = this.config.get('LIVEKIT_API_KEY', { infer: true });
    const apiSecret = this.config.get('LIVEKIT_API_SECRET', { infer: true });
    const roomPrefix = this.config.get('LIVEKIT_ROOM_PREFIX', { infer: true });
    // Blank still means voice is off (defence in depth; ConfigService reads only the validated
    // env since UL-585). Whether voice is on is not revealed to a caller who cannot read the channel.
    const response = await this.repository.withTokenAccess(
      slug,
      channelId,
      { userId: user.id, sessionId },
      (facts) => {
        if (!this.access.canReadChannelFacts(facts)) throw apiError(404, 'channel.not_found');
        // An archive keeps the history readable but closes the channel to new activity (ADR-0002 §5).
        if (facts.channel.archivedAt !== null) throw apiError(403, 'voice.channel_archived');
      },
      (tx, id) => this.revocations.record(tx, { channelIds: [id], userId: user.id }),
      async ({ channel }, generation) => {
        if (!url?.trim() || !apiKey?.trim() || !apiSecret?.trim() || !roomPrefix?.trim()) {
          throw apiError(503, 'voice.unavailable');
        }

        const room = voiceRoomName(roomPrefix, channel.id);
        const identity =
          protocol === 'generation'
            ? generationVoiceIdentity(user.id, generation)
            : legacyVoiceIdentity(user.id);
        const token = new AccessToken(apiKey, apiSecret, {
          identity,
          name: user.name,
          ...(protocol !== 'generation' && {
            attributes: { [VOICE_GENERATION_ATTRIBUTE]: generation.toString(10) },
          }),
          // Seconds. Without it the SDK signs for 6 hours.
          ttl: VOICE_TOKEN_TTL_SECONDS,
        });
        token.addGrant(voiceGrant(room));
        // toJwt() stamps `nbf` with the signing time and runs under the locks: a removal that
        // commits after us revokes a cutoff covering this `nbf`; one that committed before us was
        // already seen by the membership reads above and denied signing.
        const jwt = await token.toJwt();

        return VoiceTokenResponseSchema.parse({
          token: jwt,
          url,
          room,
          expiresAt: new Date(expiryOf(jwt) * 1000).toISOString(),
        });
      },
    );

    if (response === null) throw apiError(404, 'channel.not_found');
    return response;
  }
}
