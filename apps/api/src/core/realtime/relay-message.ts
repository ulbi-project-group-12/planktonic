import { SERVER_TO_CLIENT_EVENT_SCHEMAS, type ServerToClientEvents } from '@app/contracts';
import { z } from 'zod';

/**
 * The Redis pub/sub channel the worker publishes realtime events to and every api replica
 * subscribes to (UL-259, STACK §4.2 "Emitting from workers"). Pub/sub keeps nothing: a replica
 * that is restarting misses the event, which is fine for at-most-once events the client heals
 * (STACK §4.4).
 */
export const RT_RELAY_CHANNEL = 'rt:relay';

/** The people who read a channel, their support sessions left out (`publishToPeople`, UL-330). */
export interface PeopleScope {
  channelId: string;
  /** Only while the channel is the notification channel of this connection. */
  projectRepoId?: string;
}

/**
 * Where an event goes: one room, the live sessions of a channel's readers (ADR-0006), only the
 * people among them, or those of a project's task readers, narrowed to the readers of `channelId`
 * when given (UL-285).
 */
export interface TaskReadersScope {
  projectId: string;
  channelId?: string;
}
export type RelayTarget =
  { room: string } | { channelId: string } | { people: PeopleScope } | TaskReadersScope;

export interface RelayEventMessage {
  v: 1;
  target: RelayTarget;
  event: keyof ServerToClientEvents;
  /** Parsed with the schema of `event`. */
  payload: unknown;
}

/** A control message of the relay: every api replica disconnects this session's local sockets. */
export interface RelayDisconnectMessage {
  v: 1;
  action: 'disconnect-session';
  sessionId: string;
}

export type RelayMessage = RelayEventMessage | RelayDisconnectMessage;

/**
 * Only the personal rooms rooms.ts builds: `user:{uuid}` and `session:{uuid}`. A worker has no
 * reason to address anything else (the debug room, a room a later feature adds), so the relay
 * refuses it rather than trusting whoever wrote to the channel.
 */
const ROOM = /^(user|session):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const Envelope = z.object({
  v: z.literal(1),
  target: z.union([
    z.strictObject({ room: z.string().regex(ROOM) }),
    z.strictObject({ channelId: z.uuid() }),
    z.strictObject({
      people: z.strictObject({ channelId: z.uuid(), projectRepoId: z.uuid().optional() }),
    }),
    z.strictObject({ projectId: z.uuid(), channelId: z.uuid().optional() }),
  ]),
  event: z.string(),
  payload: z.unknown(),
});

const DisconnectEnvelope = z.strictObject({
  v: z.literal(1),
  action: z.literal('disconnect-session'),
  sessionId: z.uuid(),
});

function isServerEvent(event: string): event is keyof ServerToClientEvents {
  return Object.hasOwn(SERVER_TO_CLIENT_EVENT_SCHEMAS, event);
}

export type RelayParseResult = { ok: true; message: RelayMessage } | { ok: false; reason: string };

/**
 * Checks a message read from `rt:relay` before anything reaches a socket: valid JSON, a known
 * envelope, a personal room or a channel id, an event of the contracts' map and a payload in that
 * event's schema. Whatever fails is dropped; the reason is for the log and never echoes the
 * message (it could carry anything).
 */
export function parseRelayMessage(raw: string): RelayParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'not JSON' };
  }
  const disconnect = DisconnectEnvelope.safeParse(json);
  if (disconnect.success) return { ok: true, message: disconnect.data };
  const envelope = Envelope.safeParse(json);
  if (!envelope.success) return { ok: false, reason: 'not a relay envelope' };
  const { target, event, payload } = envelope.data;
  if (!isServerEvent(event)) return { ok: false, reason: 'unknown event' };
  const parsed = SERVER_TO_CLIENT_EVENT_SCHEMAS[event].safeParse(payload);
  if (!parsed.success) return { ok: false, reason: `invalid ${event} payload` };
  return {
    ok: true,
    message: { v: 1, target, event, payload: parsed.data },
  };
}

/** The JSON a publisher sends to `rt:relay`. */
export function encodeRelayMessage<E extends keyof ServerToClientEvents>(
  target: RelayTarget,
  event: E,
  payload: Parameters<ServerToClientEvents[E]>[0],
): string {
  const message: RelayEventMessage = { v: 1, target, event, payload };
  return JSON.stringify(message);
}

/** The control message that ends this session's sockets on every api replica. */
export function encodeRelayDisconnectSession(sessionId: string): string {
  const message: RelayDisconnectMessage = { v: 1, action: 'disconnect-session', sessionId };
  return JSON.stringify(message);
}
