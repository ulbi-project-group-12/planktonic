import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { voiceRoomName } from '@app/contracts';
import { RoomServiceClient, ServerError } from 'livekit-server-sdk';
import { AccessService } from '../../core/access/access.service.js';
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
 * Pauses before the retries of a failed removal, in ms. A removal that LiveKit did not get (a
 * network error, a 5xx) would leave the user in a call they may no longer read: an established
 * call outlives its join token. Retried in this process only, so a restart drops what is left.
 */
export const VOICE_REMOVAL_RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000, 30_000];

/**
 * Ends voice participation that lost its access (UL-442). A join token is checked only when a
 * participant connects, so someone removed from a channel would keep listening until they left:
 * after every committed removal the user is taken out of the channel rooms they can no longer
 * read. A token for a new join is refused by the same check (UL-441). Tokens already issued are
 * revoked with the removal (`revokeTokenTs`): the self-hosted server runs v1.14.0 with its token
 * revocation list enabled (infra/livekit/livekit.yaml), which keeps each revocation longer than
 * a token lives (VOICE_TOKEN_TTL_SECONDS), so a removed user cannot rejoin with a token issued
 * before the removal. A server without the list ignores the cutoff; there such a token would
 * still open the room for up to its 10 minutes.
 */
@Injectable()
export class VoiceRoomsService {
  private readonly logger = new Logger(VoiceRoomsService.name);

  constructor(
    @Inject(VOICE_ROOMS) private readonly rooms: VoiceRooms | null,
    private readonly access: AccessService,
  ) {}

  /** Retry pauses; tests shorten them. */
  protected retryDelaysMs: readonly number[] = VOICE_REMOVAL_RETRY_DELAYS_MS;

  /**
   * Removes `userId` from the rooms of `channelIds`. Never throws, and callers do not await it:
   * the removal from the channel is already committed and must neither fail nor wait on LiveKit.
   * A user who is not in a room (LiveKit answers 404) is the usual case and is not logged. Any
   * other failure is logged and retried after VOICE_REMOVAL_RETRY_DELAYS_MS, unless the user may
   * read the channel again by then (added back): a retry must not end a call they are allowed in.
   */
  async removeFromRooms(channelIds: readonly string[], userId: string): Promise<void> {
    if (!this.rooms || channelIds.length === 0) return;
    const { client, roomPrefix } = this.rooms;
    const identity = userId.toLowerCase();
    // Revokes the tokens issued up to the end of this second (token revocation list, see above): `nbf` is whole seconds, so a token signed in the same second as the removal goes too.
    // The same cutoff serves the retries: LiveKit accepts one up to 60 s old, past the last retry.
    const revokeTokenTs = BigInt(Math.ceil(Date.now() / 1000));
    await Promise.all(
      channelIds.map(async (channelId) => {
        const room = voiceRoomName(roomPrefix, channelId);
        for (let attempt = 0; ; attempt++) {
          try {
            await client.removeParticipant(room, identity, { revokeTokenTs });
            return;
          } catch (error) {
            // Only LiveKit's own "not in this room" answer: a 404 from a wrong URL or proxy is not.
            if (
              error instanceof ServerError &&
              error.status === 404 &&
              error.code === 'not_found'
            ) {
              return;
            }
            const delay = this.retryDelaysMs[attempt];
            this.logger.warn(
              `Failed to remove user:${identity} from voice room ${room} (attempt ${String(
                attempt + 1,
              )}${delay === undefined ? ', giving up' : ''}): ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            if (delay === undefined) return;
            await new Promise((resolve) => setTimeout(resolve, delay));
            if (await this.mayReadAgain(userId, channelId)) return;
          }
        }
      }),
    );
  }

  /** Whether the user may read the channel now; false when the check itself fails. */
  private async mayReadAgain(userId: string, channelId: string): Promise<boolean> {
    try {
      await this.access.assertCanRead({ id: userId }, channelId);
      return true;
    } catch {
      return false;
    }
  }
}
