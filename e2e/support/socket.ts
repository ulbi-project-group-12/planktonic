import type { Page } from '@playwright/test';

/**
 * Resolves once the page's socket is accepted: an event sent before that is not for this page. The
 * server's «connect» packet of Socket.IO comes over the transport in use at that moment. Call it
 * before the navigation that opens the socket, and await it after.
 */
export async function socketConnected(page: Page): Promise<void> {
  const isConnect = (packet: string) => packet.includes('40{"sid"');
  await Promise.any([
    page.waitForResponse(
      async (response) =>
        response.url().includes('/socket.io/') && isConnect(await response.text().catch(() => '')),
    ),
    page.waitForEvent('websocket').then((socket) =>
      socket.waitForEvent('framereceived', {
        predicate: ({ payload }) => isConnect(payload.toString()),
      }),
    ),
  ]);
}

/**
 * Counts the Socket.IO connections the page opens from now on: on a page that is already connected,
 * each one is a reconnect, after which the app reads its data again, whatever events it got. A new
 * connection starts with a long-polling handshake, the only request without a session id.
 */
export function watchReconnects(page: Page): () => number {
  let reconnects = 0;
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/socket.io/' && !url.searchParams.has('sid')) reconnects += 1;
  });
  return () => reconnects;
}
