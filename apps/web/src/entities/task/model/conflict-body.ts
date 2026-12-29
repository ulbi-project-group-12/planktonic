import { HIDDEN_SOURCE } from './source-access';

/**
 * The body of a task version conflict of an older api (a deploy under way, a rollback) as this web
 * can read it, so that the conflict is handled as usual. The contract stays strict about the api's
 * current answers.
 *
 * - Before UL-304 the task has no `blockedReason`: that api knows of no blocking, so it is `null`.
 * - Before UL-884 a source in a closed channel still has its ids: they are dropped here.
 */
export function asCurrentConflict(body: unknown): unknown {
  if (!isObject(body) || !isObject(body.task)) return body;
  const task = { blockedReason: null, ...body.task };
  const source = body.task.sourceMessage;
  const isClosed = isObject(source) && source.channelReadable === false;
  return { ...body, task: isClosed ? { ...task, sourceMessage: HIDDEN_SOURCE } : task };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
