import { useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { ChannelId } from '@app/contracts';
import { closeThread, onOpenThreadChange, openThread } from './thread';

/** An id from the address, or null: a malformed one is ignored, as `?message=` is. */
function idOf(params: URLSearchParams, name: string): string | null {
  const id = ChannelId.safeParse(params.get(name));
  return id.success ? id.data.toLowerCase() : null;
}

/** Takes the thread out of the address, unless the address has moved on to something else. */
function dropThreadFromAddress(rootId: string): void {
  const url = new URL(window.location.href);
  if (idOf(url.searchParams, 'thread') !== rootId) return;
  url.searchParams.delete('thread');
  url.searchParams.delete('message');
  window.history.replaceState(null, '', url);
}

/**
 * Opens the thread the address names (UL-841): `?thread=<root id>`, with `?message=<reply id>` for
 * one reply in it (a notification, a mention in "My work"). Returns that reply's id for the panel.
 *
 * Once the user closes the thread or opens another one, the address drops it: a reload does not
 * bring it back, and the same link opens it again (without that, the address would not change and
 * nothing would happen). The other way round, browser Back out of the link closes the thread.
 */
export function useThreadLink(
  channelId: string,
): { rootId: string; replyId: string | null } | null {
  const params = useSearchParams();
  const rootId = idOf(params, 'thread');
  const replyId = idOf(params, 'message');

  useEffect(() => {
    if (rootId === null) return undefined;
    openThread(channelId, rootId);
    let isOpen = true;
    const unsubscribe = onOpenThreadChange((open) => {
      if (open?.channelId === channelId && open.rootId === rootId) return;
      isOpen = false;
      dropThreadFromAddress(rootId);
    });
    return () => {
      unsubscribe();
      // The address moved on by itself (browser Back): the panel it opened goes with it.
      if (isOpen) closeThread();
    };
  }, [channelId, rootId]);

  return rootId === null ? null : { rootId, replyId };
}
