import type { StandupAnswer, SubmitStandupAnswerRequest } from '@app/contracts';

/**
 * Which is the later state of the caller's answer: what the page has read, or what a send, whose
 * response may be late, stored. One message counts by its version; of two messages the one posted
 * later wins. A page that has read "no answer" gives no version or time: if the send rewrote the
 * message it was based on, that message has been deleted since. Otherwise nothing tells a deletion
 * from a day read before the send, so the stored answer is taken and the next read decides.
 */
export function laterAnswer(
  read: StandupAnswer | null,
  stored: StandupAnswer,
  base: SubmitStandupAnswerRequest['base'],
): StandupAnswer | null {
  if (read === null) return stored.messageId === base?.messageId ? null : stored;
  const readIsLater =
    read.messageId === stored.messageId
      ? read.version > stored.version
      : Date.parse(read.createdAt) > Date.parse(stored.createdAt);
  return readIsLater ? read : stored;
}
