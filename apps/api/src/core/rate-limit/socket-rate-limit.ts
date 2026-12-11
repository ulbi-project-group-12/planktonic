import { Logger } from '@nestjs/common';
import type { RateLimitedAck } from '@app/contracts';
import type { Event } from 'socket.io';
import { errorBody } from '../errors/api-error.js';
import type { RateLimitPolicy } from './rate-limit.policies.js';
import { rateLimitedBody, type UserRateLimits } from './user-rate-limits.js';

/**
 * Which client → server events count against which policy. An event not named here passes
 * unlimited. UL-240 adds the `typing` event itself; its name must stay the key here.
 */
export const SOCKET_EVENT_POLICIES: Readonly<Partial<Record<string, RateLimitPolicy>>> = {
  typing: 'typing',
};

type Ack = (response: unknown) => void;

const logger = new Logger('SocketRateLimit');

/**
 * Socket side of the per-user limits (UL-417): a socket.io middleware (`socket.use`) that counts
 * each limited event against the same Redis buckets as the REST guard. A refused event never
 * reaches its handler:
 *
 * - with an ack (the last argument is a function), the ack gets `{ error: RateLimitedResponse }`,
 *   the very body a REST `429` carries;
 * - without one (`typing`), it is dropped silently.
 *
 * A limited event reaches its handler after a Redis round trip, so a later unlimited event of
 * the same socket can overtake it: map only events whose order does not matter (`typing`).
 *
 * When Redis fails the event is dropped too, and an ack gets `service.unavailable`: an
 * unlimited pass is what the limit exists to prevent. Nothing is passed to `next(err)`, which
 * would reach the client as a socket `error` event instead of the ack.
 */
export function socketRateLimit(
  limits: Pick<UserRateLimits, 'consume'>,
  userId: string,
  policies: Readonly<Partial<Record<string, RateLimitPolicy>>> = SOCKET_EVENT_POLICIES,
): (packet: Event, next: (error?: Error) => void) => void {
  return (packet, next) => {
    const [event, ...args] = packet;
    const policy = typeof event === 'string' ? policies[event] : undefined;
    if (!policy) {
      next();
      return;
    }
    const last: unknown = args.at(-1);
    const ack = typeof last === 'function' ? (last as Ack) : undefined;
    limits.consume(policy, userId).then(
      (decision) => {
        if (decision.allowed) next();
        else ack?.({ error: rateLimitedBody(decision.retryAfterMs) } satisfies RateLimitedAck);
      },
      () => {
        logger.warn(`Rate limit of ${event} unavailable; event dropped`);
        ack?.({ error: errorBody(503, 'service.unavailable') });
      },
    );
  };
}
