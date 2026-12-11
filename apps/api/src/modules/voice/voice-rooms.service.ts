import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { voiceRoomName } from '@app/contracts';
import { RoomServiceClient, ServerError } from 'livekit-server-sdk';
import type { Env } from '../../core/config/env.js';

/** The part of LiveKit's `RoomServiceClient` this service uses; tests replace it. */
export interface VoiceRoomClient {
  removeParticipant(
    room: string,
    identity: string,
    options?: { revokeTokenTs?: bigint },
  ): Promise<void>;
}

/** Seconds a LiveKit call may take: a removal must not hang on an unreachable server. */
const LIVEKIT_REQUEST_TIMEOUT_SECONDS = 3;

/**
 * The LiveKit room client and the environment prefix of room names (`LIVEKIT_ROOM_PREFIX`):
 * staging and prod share one LiveKit server, so a room is `<prefix>:ch_<channelId>`.
 */
export interface VoiceRooms {
  client: VoiceRoomClient;
  roomPrefix: string;
}

/** DI token of the voice rooms: `null` when voice is off (no LIVEKIT_* settings). */
export const VOICE_ROOMS = Symbol('VOICE_ROOMS');

/** Builds the room client and prefix from the env, or `null` when voice is not configured. */
export function voiceRoomsFactory(config: ConfigService<Env>): VoiceRooms | null {
  const url = config.get('LIVEKIT_URL', { infer: true })?.trim();
  const apiKey = config.get('LIVEKIT_API_KEY', { infer: true })?.trim();
  const apiSecret = config.get('LIVEKIT_API_SECRET', { infer: true })?.trim();
  const roomPrefix = config.get('LIVEKIT_ROOM_PREFIX', { infer: true })?.trim();
  if (!url || !apiKey || !apiSecret || !roomPrefix) return null;
  // The SDK turns ws:// and wss:// into http:// and https:// for its API calls.
  const client = new RoomServiceClient(url, apiKey, apiSecret, {
    requestTimeout: LIVEKIT_REQUEST_TIMEOUT_SECONDS,
  });
  return { client, roomPrefix };
}

/**
 * Ends voice participation that lost its access (UL-442). A join token is checked only when a
 * participant connects, so someone removed from a channel would keep listening until they left:
 * after every committed removal the user is taken out of the channel rooms they can no longer
 * read. A token for a new join is refused by the same check (UL-441), so they cannot come back.
 */
@Injectable()
export class VoiceRoomsService {
  private readonly logger = new Logger(VoiceRoomsService.name);

  constructor(@Inject(VOICE_ROOMS) private readonly rooms: VoiceRooms | null) {}

  /**
   * Removes `userId` from the rooms of `channelIds`. Never throws, and callers do not await it:
   * the removal from the channel is already committed and must neither fail nor wait on LiveKit. A user who is not in a room (LiveKit
   * answers 404) is the usual case and is not logged; any other failure is logged as a warning.
   */
  async removeFromRooms(channelIds: readonly string[], userId: string): Promise<void> {
    if (!this.rooms || channelIds.length === 0) return;
    const { client, roomPrefix } = this.rooms;
    const identity = userId.toLowerCase();
    // Revokes the tokens issued before now (their `nbf` is earlier): the user's current join token,
    // valid for up to 10 minutes, and any refreshed one the server pushed to their client, would
    // otherwise let them rejoin at once. A new token needs read access again (UL-441).
    const revokeTokenTs = BigInt(Math.floor(Date.now() / 1000));
    await Promise.all(
      channelIds.map(async (channelId) => {
        const room = voiceRoomName(roomPrefix, channelId);
        try {
          await client.removeParticipant(room, identity, { revokeTokenTs });
        } catch (error) {
          // Only LiveKit's own "not in this room" answer: a 404 from a wrong URL or proxy is logged.
          if (error instanceof ServerError && error.status === 404 && error.code === 'not_found') {
            return;
          }
          this.logger.warn(
            `Failed to remove user:${identity} from voice room ${room}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }),
    );
  }
}
