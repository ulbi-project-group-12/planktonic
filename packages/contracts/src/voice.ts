// Voice rooms (phase 15, UL-441): the join token of a channel's LiveKit room. Our server decides
// who may enter (channel read access, ADR-0002 §4); LiveKit only checks the token's signature.
import { z } from 'zod';
import { ChannelIdParamsSchema } from './channel.js';

/**
 * Lifetime of a join token. LiveKit checks the token only when a participant connects (and
 * reconnects), so a short lifetime does not cut a long call: it only limits how long a leaked or
 * stale token can still open the room.
 */
export const VOICE_TOKEN_TTL_SECONDS = 600;

/**
 * The environment a LiveKit room belongs to, e.g. `staging` or `prod` (the api's
 * LIVEKIT_ROOM_PREFIX). Environments may share one LiveKit server, whose room names form a single
 * namespace for every API key: without this prefix a staging token could open a prod room.
 */
export const VOICE_ROOM_ENV_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** After the environment: every channel room is `ch_<channelId>`, the id in lowercase. */
export const VOICE_CHANNEL_ROOM_PREFIX = 'ch_';

/** The LiveKit room of a channel in an environment: `<env>:ch_<channelId>`, one per channel. */
export function voiceRoomName(environment: string, channelId: string): string {
  if (!VOICE_ROOM_ENV_PATTERN.test(environment)) {
    throw new Error('voiceRoomName: the environment prefix must match VOICE_ROOM_ENV_PATTERN');
  }
  return `${environment}:${VOICE_CHANNEL_ROOM_PREFIX}${channelId.toLowerCase()}`;
}

/** `POST /workspaces/:slug/channels/:channelId/voice/token` takes no body, only the path. */
export const VoiceTokenParamsSchema = ChannelIdParamsSchema;

export type VoiceTokenParams = z.infer<typeof VoiceTokenParamsSchema>;

export const VoiceTokenResponseSchema = z
  .object({
    /** LiveKit access token (JWT) for this room only. */
    token: z.string().min(1),
    /** LiveKit server the client connects to, `wss://…` (`ws://…` locally). */
    url: z.url({ protocol: /^wss?$/ }),
    /** The room the token opens: `<env>:ch_<channelId>`, e.g. `prod:ch_0193…`. */
    room: z.string().regex(/^[a-z][a-z0-9-]{0,31}:ch_[0-9a-f-]+$/),
    /** When the token stops opening the room; a client that has not joined by then asks again. */
    expiresAt: z.iso.datetime(),
  })
  .meta({ id: 'VoiceTokenResponse' });

export type VoiceTokenResponse = z.infer<typeof VoiceTokenResponseSchema>;
