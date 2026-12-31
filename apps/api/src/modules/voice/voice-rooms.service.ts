import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { voiceRoomName } from '@app/contracts';
import { type ParticipantInfo, RoomServiceClient, ServerError } from 'livekit-server-sdk';
import type { Env } from '../../core/config/env.js';

/** The part of LiveKit's `RoomServiceClient` this service uses; tests replace it. */
export interface VoiceRoomClient {
  removeParticipant(
    room: string,
    identity: string,
    options?: { revokeTokenTs?: bigint },
  ): Promise<void>;
  getParticipant(
    room: string,
    identity: string,
  ): Promise<Pick<ParticipantInfo, 'sid' | 'attributes' | 'permission'>>;
  updateParticipant(
    room: string,
    identity: string,
    options: { permission: NonNullable<ParticipantInfo['permission']> },
  ): Promise<unknown>;
}

/**
 * Seconds a LiveKit call may take, connection and body included: the worker makes one of its calls
 * with a database connection and a voice state lock held. Below 5 s the SDK also makes one attempt
 * only (no region failover), so this bounds the whole call.
 */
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
 * True only for LiveKit's own "participant is not in this room" answer. A 404 from a wrong URL or a
 * proxy (no `code: 'not_found'`) is a failure and must never be acknowledged as a revocation.
 */
export function isParticipantNotFound(error: unknown): boolean {
  return error instanceof ServerError && error.status === 404 && error.code === 'not_found';
}

/**
 * Low-level, idempotent LiveKit removal of ONE identity from ONE channel's room (UL-767, ADR-0010).
 * Called by the worker's revocation processor only; retries, durability and generation rules live
 * in Postgres and BullMQ, never in this process's memory. `revokeTokenTs` revokes tokens whose
 * `nbf` is before the cutoff (LiveKit token revocation list, `infra/livekit/livekit.yaml`).
 */
@Injectable()
export class VoiceRoomsService {
  constructor(@Inject(VOICE_ROOMS) private readonly rooms: VoiceRooms | null) {}

  /** False while LIVEKIT_* is empty: no token can be issued and no LiveKit call can be made. */
  get enabled(): boolean {
    return this.rooms !== null;
  }

  /**
   * Resolves when the participant was removed or was already absent (404 `not_found`). Throws when
   * LiveKit is not configured (so a revocation is never acknowledged while voice is off), or on any
   * other RPC failure (the processor leaves `completed_at` null and BullMQ retries).
   */
  async removeParticipant(
    channelId: string,
    identity: string,
    revokeTokenTs: bigint,
  ): Promise<void> {
    if (!this.rooms) {
      throw new Error('LiveKit voice is not configured');
    }
    const room = voiceRoomName(this.rooms.roomPrefix, channelId);
    try {
      await this.rooms.client.removeParticipant(room, identity, { revokeTokenTs });
    } catch (error) {
      if (isParticipantNotFound(error)) return;
      throw error;
    }
  }

  /** The connected participant of this identity, or `null` when nobody has it. */
  async findParticipant(
    channelId: string,
    identity: string,
  ): Promise<Pick<ParticipantInfo, 'sid' | 'attributes' | 'permission'> | null> {
    if (!this.rooms) throw new Error('LiveKit voice is not configured');
    try {
      return await this.rooms.client.getParticipant(
        voiceRoomName(this.rooms.roomPrefix, channelId),
        identity,
      );
    } catch (error) {
      if (isParticipantNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Revokes the identity's tokens that are more than a minute old and leaves the connected participant
   * in the room (UL-1098). LiveKit 1.14 does this on every permission update, an unchanged one
   * included: it sends the participant a new token and refuses older ones, with a minute of leeway. It does
   * not report a revocation that it could not store, so a caller must not rely on it.
   */
  async revokeOlderTokens(
    channelId: string,
    identity: string,
    permission: NonNullable<ParticipantInfo['permission']>,
  ): Promise<void> {
    if (!this.rooms) throw new Error('LiveKit voice is not configured');
    await this.rooms.client.updateParticipant(
      voiceRoomName(this.rooms.roomPrefix, channelId),
      identity,
      { permission },
    );
  }
}
