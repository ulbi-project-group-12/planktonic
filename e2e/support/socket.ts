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
