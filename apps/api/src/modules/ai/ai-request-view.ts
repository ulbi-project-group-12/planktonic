import {
  AI_REQUEST_ERROR_CODES,
  AI_STATUS_EVENT,
  type AiRequest,
  type AiRequestErrorCode,
  AiScope,
  type AiStatus,
  errorMessage,
} from '@app/contracts';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { chatGateOf } from './ai-chat-gate.js';
import { AI_PRIORITY, AI_QUEUE_MAX_WAIT_MS, type AiPriority } from './ai-priority.js';
import { catchupAfterSeq } from './ai-request-params.js';
import type { AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import { readStoredAnswer } from './ai-stored-answer.js';
import type { ProviderGate } from './provider-gate.js';

/** Where a QUEUED request stands. */
export interface AiQueuePlace {
  position: number;
  etaMs?: number;
}

/**
 * The place of a QUEUED row, or null once it is no longer queued. `atLeastMs` is a wait the gate does
 * not know of, for overloaded models; it is asked only when the gate has an estimate, and one that
 * cannot be read leaves that as it is. An interactive request is never told more than is left until its
 * queue limit: it waits no longer, and ends `ai.queue_timeout` then.
 *
 * A workspace with an own provider has a line of its own, and a wait only while that provider has asked
 * for a pause or its minute is full: how fast it answers is not known.
 */
export async function queuePlace(
  repository: AiRequestsRepository,
  gate: ProviderGate,
  row: AiRequestRow,
  atLeastMs: () => Promise<number>,
): Promise<AiQueuePlace | null> {
  const position = await repository.queuePosition(row);
  if (position === null) return null;
  const priority = row.priority as AiPriority;
  const { key, limits, own } = chatGateOf(row.workspaceId, row.workspace?.aiSettings);
  let waitMs: number;
  if (own) {
    const now = await gate.peek(key, priority, { limits }).catch(() => null);
    if (now === null || now.allowed) return { position };
    waitMs = now.retryInMs;
  } else {
    const etaMs = await gate.estimateWaitMs(key, priority, position);
    if (etaMs === undefined) return { position };
    waitMs = Math.max(etaMs, await atLeastMs().catch(() => 0));
  }
  if (row.priority !== AI_PRIORITY.INTERACTIVE) return { position, etaMs: waitMs };
  const leftMs = row.createdAt.getTime() + AI_QUEUE_MAX_WAIT_MS - Date.now();
  return { position, etaMs: Math.min(waitMs, Math.max(0, leftMs)) };
}

function requestError(code: string | null): AiRequest['error'] {
  if (code === null) return null;
  // A stored code outside the contract (an old row) still reads as a generic failure.
  const known = (AI_REQUEST_ERROR_CODES as readonly string[]).includes(code)
    ? (code as AiRequestErrorCode)
    : 'ai.generation_failed';
  return { code: known, message: errorMessage(known) };
}

/**
 * The row as its author reads it; `place` only for a QUEUED one. The result and its
 * citations are returned as stored: the service checks them against the reader.
 */
export function toAiRequest(row: AiRequestRow, place: AiQueuePlace | null = null): AiRequest {
  const afterSeq = catchupAfterSeq(row);
  return {
    id: row.id,
    kind: row.kind,
    scope: AiScope.parse(row.scope),
    question: row.question,
    ...(afterSeq === null ? {} : { afterSeq }),
    status: row.status,
    position: null,
    ...(row.status === 'QUEUED' ? place : null),
    result: row.status === 'DONE' ? (readStoredAnswer(row.result)?.result ?? null) : null,
    error: row.status === 'ERROR' ? requestError(row.errorCode) : null,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/** `ai:status` to the author's room, after the row moved. */
export function publishAiStatus(
  publisher: RealtimePublisher,
  userId: string,
  requestId: string,
  status: AiStatus,
  errorCode: AiRequestErrorCode | null = null,
  place: AiQueuePlace | null = null,
): void {
  publisher.publish(userRoom(userId), AI_STATUS_EVENT, {
    requestId,
    status,
    position: null,
    ...place,
    error: requestError(errorCode),
  });
}
