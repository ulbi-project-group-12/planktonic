import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { voiceRoomName } from '@app/contracts';
import { RoomServiceClient, ServerError } from 'livekit-server-sdk';
import type { Env } from '../../core/config/env.js';

/** The part of LiveKit's `RoomServiceClient` this service uses; tests replace it. */
export interface VoiceRoomClient {
  removeParticipant(room: string, identity: string): Promise<void>;
}

/** DI token of the LiveKit room client: `null` when voice is off (no LIVEKIT_* settings). */
export const VOICE_ROOM_CLIENT = Symbol('VOICE_ROOM_CLIENT');

/** Builds the room client from the env, or `null` when voice is not configured. */
export function voiceRoomClientFactory(config: ConfigService<Env>): VoiceRoomClient | null {
  const url = config.get('LIVEKIT_URL', { infer: true })?.trim();
  const apiKey = config.get('LIVEKIT_API_KEY', { infer: true })?.trim();
  const apiSecret = config.get('LIVEKIT_API_SECRET', { infer: true })?.trim();
  if (!url || !apiKey || !apiSecret) return null;
  // The SDK turns ws:// and wss:// into http:// and https:// for its API calls.
  return new RoomServiceClient(url, apiKey, apiSecret);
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

  constructor(@Inject(VOICE_ROOM_CLIENT) private readonly client: VoiceRoomClient | null) {}

  /**
   * Removes `userId` from the rooms of `channelIds`. Never throws: the removal from the channel is
   * already committed and must not fail because of LiveKit. A user who is not in a room (LiveKit
   * answers 404) is the usual case and is not logged; any other failure is logged as a warning.
   */
  async removeFromRooms(channelIds: readonly string[], userId: string): Promise<void> {
    if (!this.client || channelIds.length === 0) return;
    const identity = userId.toLowerCase();
    await Promise.all(
      channelIds.map(async (channelId) => {
        const room = voiceRoomName(channelId);
        try {
          await this.client?.removeParticipant(room, identity);
        } catch (error) {
          if (error instanceof ServerError && error.status === 404) return;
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
