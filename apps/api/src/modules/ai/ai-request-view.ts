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
import type { AiPriority } from './ai-priority.js';
import type { AiRequestRow, AiRequestsRepository } from './ai-requests.repository.js';
import { AI_CHAT_GATE_KEY, type ProviderGate } from './provider-gate.js';

/** Where a QUEUED request stands. */
export interface AiQueuePlace {
  position: number;
  etaMs?: number;
}

/** The place of a QUEUED row, or null once it is no longer queued. */
export async function queuePlace(
  repository: AiRequestsRepository,
  gate: ProviderGate,
  row: AiRequestRow,
): Promise<AiQueuePlace | null> {
  const position = await repository.queuePosition(row);
  if (position === null) return null;
  const etaMs = await gate.estimateWaitMs(AI_CHAT_GATE_KEY, row.priority as AiPriority, position);
  return { position, ...(etaMs === undefined ? {} : { etaMs }) };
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
 * The row as its author reads it; `place` only for a QUEUED one. Citations are returned as stored; checking them against the reader on every read
 * arrives with the handlers that produce them (UL-397).
 */
export function toAiRequest(row: AiRequestRow, place: AiQueuePlace | null = null): AiRequest {
  const result = row.status === 'DONE' ? AiResult.safeParse(row.result) : null;
  return {
    id: row.id,
    kind: row.kind,
    scope: AiScope.parse(row.scope),
    question: row.question,
    status: row.status,
    position: null,
    ...(row.status === 'QUEUED' ? place : null),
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
