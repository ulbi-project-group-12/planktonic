// "No event" without a timer: each app sends a debug ping through the adapter, and once a client
// has it, everything that app broadcast before the ping has arrived too (one instance's
// broadcasts stay in order, see message-new.int-spec.ts).
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import { INSTANCE_ID } from '../../../src/core/instance/instance-id.provider.js';
import {
  DEBUG_EVENT,
  type DebugPing,
  RealtimeService,
} from '../../../src/modules/realtime/realtime.service.js';
import { waitForEvent } from './events.js';

/**
 * Call it after the code that could publish the unwanted event has finished its emit. Pass every
 * app that could be the one to publish it.
 */
export async function barrier(
  apps: readonly INestApplication[],
  clients: readonly Socket[],
): Promise<void> {
  for (const app of apps) {
    const instanceId = app.get<string>(INSTANCE_ID);
    const pings = clients.map((client) =>
      waitForEvent<DebugPing>(client, DEBUG_EVENT, {
        match: (ping) => ping.instanceId === instanceId,
      }),
    );
    app.get(RealtimeService).emitDebugPing();
    await Promise.all(pings);
  }
}
