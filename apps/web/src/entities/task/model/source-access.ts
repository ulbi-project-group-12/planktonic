import type { TaskResponse } from '@app/contracts';

/** What the card shows of the discussion its task came from. */
type Discussion = Pick<TaskResponse, 'sourceMessage' | 'thread'>;

/** A source in a channel the reader may not read, as the server sends it (UL-884). */
export const HIDDEN_SOURCE = {
  messageId: null,
  channelId: null,
  authorName: null,
  preview: null,
  deleted: false,
  channelReadable: false,
} satisfies NonNullable<TaskResponse['sourceMessage']>;

/** The task without anything of the lost channels (lower-case ids); the same one if it has nothing. */
export function withoutChannels(task: TaskResponse, channelIds: readonly string[]): TaskResponse {
  const isLost = (id: string | null | undefined) =>
    typeof id === 'string' && channelIds.includes(id.toLowerCase());
  const { sourceMessage, thread } = task;
  const losesSource = isLost(sourceMessage?.channelId);
  const losesThread = thread?.readable === true && isLost(thread.channelId);
  if (!losesSource && !losesThread) return task;
  return {
    ...task,
    ...(losesSource ? { sourceMessage: HIDDEN_SOURCE } : {}),
    ...(losesThread ? { thread: { readable: false } } : {}),
  };
}

/**
 * The discussion of the answer to a save, over the card that shows `card`. The answer may have been
 * written before the reader lost the channel, so what the card already hides stays hidden: only a
 * read asked later shows it again.
 */
export function keepHidden(card: Discussion, answer: TaskResponse): TaskResponse {
  return {
    ...answer,
    ...(card.sourceMessage?.channelReadable === false ? { sourceMessage: HIDDEN_SOURCE } : {}),
    ...(card.thread?.readable === false ? { thread: card.thread } : {}),
  };
}
