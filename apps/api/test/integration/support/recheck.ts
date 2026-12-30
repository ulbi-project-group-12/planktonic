// The gateway checks the session of a socket once more after it is registered
// (`RealtimeGateway.confirm`), and a client may see `connect` before that check has its answer.
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import { expect } from 'vitest';
import { RealtimeGateway } from '../../../src/modules/realtime/realtime.gateway.js';
import { waitFor } from './wait.js';

/**
 * Waits until that check has kept the client's socket on `app`. For a spec that ends a session and
 * expects its socket to stay open: a check that is still reading would find the ended session and
 * rightly close the socket. The gateway marks a socket `present` only after the check. An
 * impersonation socket never gets the mark.
 *
 * The periodic check closes such a socket too: a spec that uses this also turns off
 * `RealtimeService.startSessionCheck`.
 */
export async function keptByRecheck(app: INestApplication, client: Socket): Promise<void> {
  await waitFor(() => {
    const socket = app.get(RealtimeGateway).server.sockets.sockets.get(client.id ?? '');
    expect(socket?.data).toMatchObject({ present: true });
  });
}
