import type { Query, QueryClient } from '@tanstack/react-query';
import {
  CHANNEL_CHANGED_EVENT,
  CHANNEL_UPDATED_EVENT,
  DIRECT_MESSAGES_CHANGED_EVENT,
  FILE_READY_EVENT,
  MENTION_NEW_EVENT,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  NOTIFICATION_NEW_EVENT,
  PIN_ADDED_EVENT,
  PIN_REMOVED_EVENT,
  REACTION_CHANGED_EVENT,
  READ_UPDATED_EVENT,
  SCHEDULED_MESSAGES_CHANGED_EVENT,
  TASK_CREATED_EVENT,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  TYPING_EVENT,
} from '@app/contracts';
import {
  assertSessionStamp,
  channelGetById,
  channelLeave,
  getApiErrorCode,
  getSessionStamp,
  getSocket,
  hasApiStatus,
} from '@/shared/api';
import { onChannelsLost } from './access-events';

/** How often one leave asks for the channel: each sign of a return makes the last answer old. */
const QUESTIONS_MAX = 2;

/** The server let the person out, or says that they are in no such channel; no answer else does. */
const isNotInChannel = (error: unknown) =>
  hasApiStatus(error, 404) && getApiErrorCode(error)?.code === 'channel.not_found';

/** The person is in the channel again, or it could not be settled that they are not. */
class StillInChannelError extends Error {
  constructor() {
    super('still in the channel');
    this.name = 'StillInChannelError';
  }
}

/**
 * Every event that names a channel, except `channel:removed` (a test holds this against the
 * contract). Most go to the readers of the channel only. One to the person themselves may come late
 * for a channel they have left: it costs one more question, a missed one could cost the draft.
 */
export const SIGN_EVENTS = [
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  MESSAGE_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  THREAD_REPLY_DELETED_EVENT,
  REACTION_CHANGED_EVENT,
  TYPING_EVENT,
  PIN_ADDED_EVENT,
  PIN_REMOVED_EVENT,
  FILE_READY_EVENT,
  TASK_CREATED_EVENT,
  CHANNEL_CHANGED_EVENT,
  CHANNEL_UPDATED_EVENT,
  DIRECT_MESSAGES_CHANGED_EVENT,
  MENTION_NEW_EVENT,
  READ_UPDATED_EVENT,
  NOTIFICATION_NEW_EVENT,
  SCHEDULED_MESSAGES_CHANGED_EVENT,
] as const;

const fieldsOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/**
 * The channel that a live event names. Not by the schema of the event: that refuses a newer server's
 * event with a value this client does not know yet, and a missed sign could cost the draft.
 */
function channelNamedIn(payload: unknown): string | undefined {
  const event = fieldsOf(payload);
  const { message } = fieldsOf(event.notification);
  return [event, event.message, event.reply, event.pin, message]
    .map((holder) => fieldsOf(holder).channelId)
    .find((channelId) => typeof channelId === 'string');
}

/** Whether the data of this query says that the person can read the channel (a lower-case id). */
function showsChannel({ queryKey, state }: Query, id: string): boolean {
  const [scope, channelId] = queryKey;
  if (typeof scope !== 'string') return false;
  if (scope === 'thread' || scope === 'channel-unread-window') {
    return typeof channelId === 'string' && channelId.toLowerCase() === id;
  }
  if (`${scope.toLowerCase()}/`.includes(`/channels/${id}/`)) return true;
  if (!/\/(?:channels|direct-messages|group-conversations)$/.test(scope)) return false;
  const rows: unknown = state.data;
  return (
    Array.isArray(rows) &&
    rows.some((row: { id?: string; channelId?: string }) =>
      [row.id, row.channelId].some((value) => value?.toLowerCase() === id),
    )
  );
}

/**
 * Follows every sign that the person is in the channel: an answered read of it or of a list that has
 * it, whenever it was asked for, and its live events. The server tells nobody that they were added
 * back, so these are the only signs of it. Live events come in order on one connection: those from
 * before a `channel:removed` are of the membership that it ended.
 */
function watchMembership(queryClient: QueryClient, channelId: string) {
  const id = channelId.toLowerCase();
  const socket = getSocket();
  let reads = 0;
  let live = 0;
  let isRemoved = false;
  const onLive = (payload: unknown) => {
    if (channelNamedIn(payload)?.toLowerCase() === id) live += 1;
  };
  for (const event of SIGN_EVENTS) socket.on(event, onLive);
  const stopLost = onChannelsLost(queryClient, (ids) => {
    if (!ids.includes(id)) return;
    isRemoved = true;
    live = 0;
  });
  const stopReads = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return;
    const { action } = event;
    if (action.type !== 'success' || action.manual) return;
    if (showsChannel(event.query as Query, id)) reads += 1;
  });
  return {
    /** Forgets the signs so far: the next answer is newer than they are. */
    startAnew: () => {
      reads = 0;
      live = 0;
    },
    hasSign: () => reads + live > 0,
    isRemoved: () => isRemoved,
    stop: () => {
      for (const event of SIGN_EVENTS) socket.off(event, onLive);
      stopLost();
      stopReads();
    },
  };
}

/**
 * Leaves the channel and calls `onOut` once that is certain, with nothing awaited between the last
 * look at the signs and the call: what it deletes is gone for good (UL-1021). Rejects otherwise, and
 * then nothing may be deleted; another try is safe, since the server answers "not found" to whoever
 * is out already.
 *
 * | The answer | No sign since it was asked for | A sign |
 * | --- | --- | --- |
 * | 204, `channel.not_found` | out | the channel is asked for |
 * | another refusal, none at all | rejects; after a `channel:removed` the channel is asked for | same |
 * | the channel itself | rejects: the person is in it | rejects |
 *
 * An answer to another session than the one that asked decides nothing.
 */
export async function leaveChannel(
  queryClient: QueryClient,
  slug: string,
  channelId: string,
  onOut: () => void,
): Promise<void> {
  const stamp = getSessionStamp();
  const membership = watchMembership(queryClient, channelId);
  /** Whether the person is out by this answer; undefined when it is too old to say. */
  const isOutBy = async (request: () => Promise<unknown>, whenAnswered: boolean) => {
    membership.startAnew();
    let isOut = whenAnswered;
    let failure: unknown = new StillInChannelError();
    try {
      await request();
    } catch (error) {
      failure = error;
      isOut = isNotInChannel(error);
    }
    // Before another request too: it would go out with the token of the next account.
    assertSessionStamp(stamp);
    return { isOut, failure, isOld: membership.hasSign() };
  };
  try {
    let answer = await isOutBy(() => channelLeave(slug, channelId), true);
    if (!answer.isOut && !membership.isRemoved()) throw answer.failure;
    for (let asked = 0; !answer.isOut || answer.isOld; asked += 1) {
      if (asked === QUESTIONS_MAX) throw new StillInChannelError();
      answer = await isOutBy(() => channelGetById(slug, channelId), false);
      if (!answer.isOut) throw answer.failure;
    }
    onOut();
  } finally {
    membership.stop();
  }
}
