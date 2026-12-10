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

/** Every channel room is `ch_<channelId>`, the id in lowercase. */
export const VOICE_ROOM_PREFIX = 'ch_';

/** The LiveKit room of a channel: `ch_<channelId>`, one room per channel. */
export function voiceRoomName(channelId: string): string {
  return `${VOICE_ROOM_PREFIX}${channelId.toLowerCase()}`;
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
    /** The room the token opens: `ch_<channelId>`. */
    room: z.string().startsWith(VOICE_ROOM_PREFIX),
    /** When the token stops opening the room; a client that has not joined by then asks again. */
    expiresAt: z.iso.datetime(),
  })
  .meta({ id: 'VoiceTokenResponse' });

export type VoiceTokenResponse = z.infer<typeof VoiceTokenResponseSchema>;
