import { onlineManager } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import type { SetupServer } from 'msw/node';
import { onTestFinished } from 'vitest';

/**
 * Test-only: the browser loses the network, as its `offline` event tells React Query, and no request
 * gets through. `comeBack()` restores it and gives what is then sent without anybody pressing a
 * button: every request that is not a read. Undone when the test ends.
 */
export function goOffline(server: SetupServer): { comeBack: () => Promise<string[]> } {
  let isOffline = true;
  const sent: string[] = [];
  onlineManager.setOnline(false);
  onTestFinished(() => {
    onlineManager.setOnline(true);
  });
  server.use(
    http.all('*', ({ request }) => {
      if (isOffline) return HttpResponse.error();
      if (request.method !== 'GET') sent.push(`${request.method} ${new URL(request.url).pathname}`);
      return undefined;
    }),
  );
  return {
    comeBack: async () => {
      isOffline = false;
      onlineManager.setOnline(true);
      // Long enough for a held request to leave.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return sent;
    },
  };
}
