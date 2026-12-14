import {
  AI_REQUEST_ERROR_CODES,
  AI_STATUS_EVENT,
  type AiRequest,
  type AiRequestErrorCode,
  AiResult,
  AiScope,
  type AiStatus,
  errorMessage,
} from '@app/contracts';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import type { AiRequestRow } from './ai-requests.repository.js';

function requestError(code: string | null): AiRequest['error'] {
  if (code === null) return null;
  // A stored code outside the contract (an old row) still reads as a generic failure.
  const known = (AI_REQUEST_ERROR_CODES as readonly string[]).includes(code)
    ? (code as AiRequestErrorCode)
    : 'ai.generation_failed';
  return { code: known, message: errorMessage(known) };
}

/**
 * The row as its author reads it. `position` stays null until the provider gate computes it
 * (UL-539). Citations are returned as stored; checking them against the reader on every read
 * arrives with the handlers that produce them (UL-397).
 */
export function toAiRequest(row: AiRequestRow): AiRequest {
  const result = row.status === 'DONE' ? AiResult.safeParse(row.result) : null;
  return {
    id: row.id,
    kind: row.kind,
    scope: AiScope.parse(row.scope),
    question: row.question,
    status: row.status,
    position: null,
    result: result?.success ? result.data : null,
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
): void {
  publisher.publish(userRoom(userId), AI_STATUS_EVENT, {
    requestId,
    status,
    position: null,
    error: requestError(errorCode),
  });
}
