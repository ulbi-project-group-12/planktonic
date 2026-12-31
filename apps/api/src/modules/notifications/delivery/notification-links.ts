/**
 * The pages a notification outside the app opens. The addresses are those of the web app
 * (`apps/web/src/shared/config/routes.ts`), which the api cannot import; the spec holds them as text.
 */
export function messageLink(
  origin: string,
  { slug, channelId, messageId, threadId }: MessageAddress,
): string {
  const query = new URLSearchParams({ message: messageId });
  if (threadId !== null) query.set('thread', threadId);
  return `${workspace(origin, slug)}/channels/${channelId}?${query.toString()}`;
}

export interface MessageAddress {
  slug: string;
  channelId: string;
  messageId: string;
  /** The thread's root for a reply; null for a channel message. */
  threadId: string | null;
}

export function taskLink(
  origin: string,
  { slug, projectKey, taskKey }: { slug: string; projectKey: string; taskKey: string },
): string {
  return `${project(origin, slug, projectKey)}/tasks/${encodeURIComponent(taskKey)}`;
}

export function standupDayLink(
  origin: string,
  { slug, projectKey, localDate }: { slug: string; projectKey: string; localDate: string },
): string {
  return `${project(origin, slug, projectKey)}/standups/${encodeURIComponent(localDate)}`;
}

const workspace = (origin: string, slug: string) =>
  `${origin}/workspaces/${encodeURIComponent(slug)}`;
const project = (origin: string, slug: string, key: string) =>
  `${workspace(origin, slug)}/projects/${encodeURIComponent(key)}`;
