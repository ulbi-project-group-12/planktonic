/**
 * The body of a task version conflict as this web can read it. An api rolled back to before UL-304
 * sends the task without `blockedReason`: it knows of no blocking, so read that as `null` and let
 * the conflict be handled as usual. The contract stays strict about the api's current answers.
 */
export function withBlockedReason(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || !('task' in body)) return body;
  const { task } = body;
  if (typeof task !== 'object' || task === null) return body;
  return { ...body, task: { blockedReason: null, ...task } };
}
