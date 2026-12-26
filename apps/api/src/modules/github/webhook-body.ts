// What stands before the body of the one GitHub route that is open to the internet (UL-322). Its
// limit is above that of every other route, and the signature can only be checked over the whole
// body, so everything that can refuse a request without the body does it here, and the memory the
// bodies take together has a bound.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Logger } from '@nestjs/common';
import { apiError } from '../../core/errors/api-error.js';
import { generateRequestId, REQUEST_ID_HEADER } from '../../core/logging/request-logging.js';
import { SIGNATURE_HEADER } from './webhook-signature.js';

/**
 * The largest event we handle, in bytes. A description or a review has at most 65,536 characters,
 * and one is at most 12 bytes in JSON (two `\uXXXX` escapes; 4 bytes unescaped). An event carries
 * two such texts: `edited` the new and the old description, a review its own and the description.
 *   2 × 65,536 × 12 = 1,572,864
 * The rest (repository, people, labels) is about 30 kB in our fixtures; rounded up, some 500 kB
 * are left for it.
 */
export const WEBHOOK_BODY_LIMIT = 2 * 1024 * 1024;

/**
 * Bodies held at one time by this process. One costs up to twice the limit while its chunks are
 * joined, so 32 × 2 × 2 MB = 128 MB at worst, a quarter of the container's 512 MB. GitHub sends a
 * few events at a time and each is held for milliseconds, so honest traffic stays far below.
 */
const MAX_BODIES = 32;
/** GitHub's delivery GUID: the same on a redelivery, so it is the dedup key (UL-318). */
export const DELIVERY_ID = /^[0-9a-f-]{1,64}$/i;

/** How long a sender may take for the body: as long as GitHub itself waits for an answer. */
const BODY_TIMEOUT_MS = 10_000;

export interface WebhookBodyOptions {
  path: string;
  /** Whether this stack has a GitHub App. */
  enabled: () => boolean;
  maxBodies?: number;
  timeoutMs?: number;
}

type Next = (error?: unknown) => void;

export function isWebhookRequest(request: IncomingMessage, path: string): boolean {
  return request.method === 'POST' && request.url?.split('?', 1)[0] === path;
}

/** The refusal the headers alone call for, or null. */
function refusal({ headers }: IncomingMessage, enabled: boolean) {
  if (!enabled) {
    return apiError(503, 'service.unavailable', { message: 'GitHub integration is unavailable' });
  }
  const signature = headers['x-hub-signature-256'];
  if (typeof signature !== 'string' || !SIGNATURE_HEADER.test(signature.trim())) {
    return apiError(401, 'auth.unauthorized', { message: 'Invalid webhook signature' });
  }
  if (!/^application\/json\s*(;|$)/i.test(headers['content-type'] ?? '')) {
    return apiError(415, 'request.failed', { message: 'Expected application/json' });
  }
  if (Number(headers['content-length'] ?? 0) > WEBHOOK_BODY_LIMIT) {
    return apiError(413, 'request.too_large', { message: 'Webhook body is too large' });
  }
  return null;
}

/** Runs before the body parser; a request to any other route passes untouched. */
export function guardWebhookBody({
  path,
  enabled,
  maxBodies = MAX_BODIES,
  timeoutMs = BODY_TIMEOUT_MS,
}: WebhookBodyOptions) {
  const logger = new Logger('GithubWebhookBody');
  let held = 0;

  return function githubWebhookBody(
    request: IncomingMessage,
    response: ServerResponse,
    next: Next,
  ): void {
    if (!isWebhookRequest(request, path)) {
      next();
      return;
    }
    // A refusal here or in the body parser comes before the request logger, which gives every other
    // answer its id and its line. For a request that passes, the logger sets the header again.
    const id = generateRequestId(
      { headers: { [REQUEST_ID_HEADER]: request.headers[REQUEST_ID_HEADER] } },
      response,
    );
    const refused = refusal(request, enabled());
    // Nothing for an unsigned request: anyone can send those, as many as they like.
    if (refused?.getStatus() === 401 || refused?.getStatus() === 503) {
      next(refused);
      return;
    }
    // GitHub does not send a refused event again by itself: the line says which one is missing.
    const delivery = request.headers['x-github-delivery'];
    const known = typeof delivery === 'string' && DELIVERY_ID.test(delivery) ? delivery : 'unknown';
    const ids = `delivery ${known}, request ${id}`;
    response.once('finish', () => {
      const { statusCode } = response;
      if (statusCode === 413 || statusCode === 415) {
        logger.warn(`GitHub webhook refused with ${String(statusCode)}: ${ids}`);
      }
    });
    if (refused) {
      next(refused);
      return;
    }
    if (held >= maxBodies) {
      logger.warn(`GitHub webhook refused with 503, ${String(held)} bodies are held: ${ids}`);
      next(apiError(503, 'service.unavailable', { message: 'Too many webhook deliveries' }));
      return;
    }
    held += 1;
    // Does nothing to a request whose body has arrived: Node has destroyed that one already.
    const timer = setTimeout(() => request.destroy(), timeoutMs);
    // Emitted once however the request ends: answered, aborted by the sender or destroyed above.
    response.once('close', () => {
      clearTimeout(timer);
      held -= 1;
    });
    next();
  };
}
