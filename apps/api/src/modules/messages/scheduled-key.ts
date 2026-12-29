import type { ErrorCode } from '@app/contracts';

/**
 * Why a scheduled message fails whose key went out with another text (UL-1051): the author edited it,
 * and an ordinary send of the earlier text took the key.
 */
export const SCHEDULE_ALREADY_SENT = 'scheduled_message.already_sent' satisfies ErrorCode;

/**
 * Whether `message`, stored under the key of a scheduled message, was sent with its text. The first
 * version of a message has the text it was sent with. An edit or a delete leaves no trace of that
 * text; then `isUnchanged` decides: a client shares the key only for the very same text, so a
 * scheduled text nobody has changed since is the one that was sent.
 */
export function wasSentWith(
  scheduled: { body: string; isUnchanged: boolean },
  message: { body: string; version: number; isForward: boolean },
): boolean {
  if (message.isForward) return false;
  if (message.body === scheduled.body) return true;
  return message.version > 1 && scheduled.isUnchanged;
}
