import { z } from 'zod';
import { MessageResponse } from './message.js';

/** The most pinned messages one channel holds (UL-920); over it, `409 pin.limit_reached`. */
export const PINS_PER_CHANNEL_MAX = 100;

/**
 * A pinned message of a channel (UL-248). Pins are shared state of the channel: every reader of
 * the channel sees the same list, and anyone who can read an active channel may pin and unpin
 * (ADR-0002 §7). A message is pinned at most once; a deleted message loses its pin.
 */
export const PinResponse = z.object({
  channelId: z.uuid(),
  messageId: z.uuid(),
  /** Who pinned the message. */
  pinnedById: z.uuid(),
  /** ISO 8601 timestamp of the pin. */
  pinnedAt: z.iso.datetime(),
  /** The pinned message as the history returns it, without task plaques. */
  message: MessageResponse,
});

export type PinResponse = z.infer<typeof PinResponse>;

/** `GET /channels/:channelId/pins`: every pin of the channel, the newest pin first. */
export const GetPinsResponse = z.object({
  pins: z.array(PinResponse),
});

export type GetPinsResponse = z.infer<typeof GetPinsResponse>;
