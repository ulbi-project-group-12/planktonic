import { z } from 'zod';
import { seqCursor } from '@app/contracts';
import type { AiRequestRow } from './ai-requests.repository.js';

/** What `ai_requests.params` holds for a `CATCHUP` (UL-405). */
const CatchupParams = z.object({ afterSeq: seqCursor('afterSeq', true) });

export function catchupParams(afterSeq: string): z.infer<typeof CatchupParams> {
  return { afterSeq };
}

/**
 * The position a catch-up summarizes from. Null for another kind, and for a value that is not there or
 * not understood: an api from before the column stored none.
 */
export function catchupAfterSeq({
  kind,
  params,
}: Pick<AiRequestRow, 'kind' | 'params'>): string | null {
  if (kind !== 'CATCHUP') return null;
  const stored = CatchupParams.safeParse(params);
  return stored.success ? stored.data.afterSeq : null;
}
