type Listener = () => void;

const listeners = new Set<Listener>();

/** What an address leads to, for one of a message in a channel, or `null` for any other. */
function linkedPlace(url: URL): string | null {
  const channel = /^\/workspaces\/([^/]+)\/channels\/([^/]+)\/?$/.exec(url.pathname);
  const message = url.searchParams.get('message');
  const aroundSeq = url.searchParams.get('aroundSeq');
  if (!channel || (!message && !aroundSeq)) return null;
  return JSON.stringify([
    url.origin,
    channel[1],
    channel[2]?.toLowerCase(),
    message?.toLowerCase(),
    url.searchParams.get('thread')?.toLowerCase(),
    aroundSeq,
  ]);
}

/**
 * Called by Next at the start of every navigation of its router (`instrumentation-client.ts`): a
 * pressed `<Link>` of any kind and `router.push`. A click that opens a new tab, or that somebody has
 * prevented, starts none. A link to the message whose address is already open changes no parameter of
 * the page, so this is the only thing that tells of it (UL-1080).
 */
export function noteNavigation(
  href: string,
  type: 'push' | 'replace' | 'traverse',
  location: Pick<Location, 'href'>,
): void {
  // Back, Forward: the browser's way through its history is no press of a link.
  if (type === 'traverse') return;
  const place = linkedPlace(new URL(href, location.href));
  if (place === null || place !== linkedPlace(new URL(location.href))) return;
  // Next calls this inside its transition, which ends with the server's answer. The jump needs none.
  queueMicrotask(() => {
    for (const listener of [...listeners]) listener();
  });
}

/** Tells of each press of a link to the message whose address is already open. */
export function onRepeatedLink(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
