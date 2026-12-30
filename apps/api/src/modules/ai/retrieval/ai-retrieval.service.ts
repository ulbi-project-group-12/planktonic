import { Injectable, Logger } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import { AI_EMBED_MAX_INPUT_CHARS, AiEmbedder } from '../ai-embedder.js';
import {
  AiAccessLostError,
  AiEmbedNotConfiguredError,
  AiSearchTimeoutError,
} from '../ai-errors.js';
import { AI_PRIORITY } from '../ai-priority.js';
import type { ResolvedAiScope } from '../ai-scope-access.js';
import {
  type AiReadableScope,
  type AiRetrievalHit,
  AiRetrievalRepository,
  isReadableHit,
} from './ai-retrieval.repository.js';

export interface AiRetrievalRequest {
  /** Who asks: the search sees what this user may read, and nothing else. */
  userId: string;
  /** Where to look. It only narrows what the user may read; its ids give no access. */
  scope: Pick<ResolvedAiScope, 'workspaceId' | 'projectId' | 'channelId'>;
  question: string;
  /**
   * The last check before the question leaves the server, asked once the embedder has its slot: a
   * throw sends nothing and comes out of `search`. A handler passes its `confirmAccess`. Whatever it
   * reads, it ends with `aiSwitchNow`, from memory: only a fresh `on` is a permission to send, and no
   * wait may follow it.
   */
  confirmSend: () => Promise<void>;
  signal?: AbortSignal;
}

/**
 * Finds the chunks nearest to a question or with its words (UL-394), the best first, among those its
 * author may read right now (UL-393). The worker's only: the api has no embedding client.
 *
 * Access is read again on every call and kept nowhere: not here, not in Redis, not in a job. The
 * hits must not outlive it either, so a caller that has built a prompt from them asks
 * {@link confirmReadable} right before sending it.
 */
@Injectable()
export class AiRetrievalService {
  private readonly logger = new Logger(AiRetrievalService.name);

  constructor(
    private readonly access: AccessService,
    private readonly repository: AiRetrievalRepository,
    private readonly embedder: AiEmbedder,
  ) {}

  /** Lets the errors of the embedder and of `confirmSend` through, `ProviderGateBusyError` too. */
  async search({
    userId,
    scope,
    question,
    confirmSend,
    signal,
  }: AiRetrievalRequest): Promise<AiRetrievalHit[]> {
    if (!this.embedder.configured) throw new AiEmbedNotConfiguredError();
    const input = embeddable(question);
    if (input === '') return [];
    const startedAt = performance.now();
    const { vectors, model } = await this.embedder.embed({
      inputs: [input],
      priority: AI_PRIORITY.INTERACTIVE,
      beforeSend: confirmSend,
      ...(signal ? { signal } : {}),
    });

    // Only now: the embedding may have waited for seconds, and access may have been lost meanwhile.
    const readable = await this.readable(userId, scope);
    // Cancelled or timed out meanwhile: the scan would hold a connection for nobody.
    signal?.throwIfAborted();
    const nothing = readable.channelIds.length === 0 && readable.projectIds.length === 0;
    const hits = nothing
      ? []
      : await this.repository
          .findHybrid({
            ...readable,
            workspaceId: scope.workspaceId,
            model,
            vector: vectors[0] ?? [],
            text: input,
          })
          .catch((error: unknown) => {
            if (error instanceof AiSearchTimeoutError) {
              this.logger.warn(
                `search timed out user=${userId} workspace=${scope.workspaceId} channels=${String(readable.channelIds.length)} projects=${String(readable.projectIds.length)}`,
              );
            }
            throw error;
          });
    this.logger.log(
      `search user=${userId} workspace=${scope.workspaceId} channels=${String(readable.channelIds.length)} projects=${String(readable.projectIds.length)} hits=${String(hits.length)} durationMs=${String(Math.round(performance.now() - startedAt))}`,
    );
    return hits;
  }

  /**
   * Throws `AiAccessLostError` unless the user may still read every one of `hits`. It does not drop
   * the lost ones: their text is already in the caller's prompt.
   */
  async confirmReadable(
    userId: string,
    workspaceId: string,
    hits: readonly Pick<AiRetrievalHit, 'channelId' | 'projectId'>[],
  ): Promise<void> {
    if (hits.length === 0) return;
    const readable = await this.readable(userId, { workspaceId, projectId: null, channelId: null });
    if (!hits.every((hit) => isReadableHit(hit, readable))) throw new AiAccessLostError();
  }

  /** What the user may read inside the scope. */
  private async readable(
    userId: string,
    { workspaceId, projectId, channelId }: AiRetrievalRequest['scope'],
  ): Promise<AiReadableScope> {
    const user = { id: userId };
    if (channelId !== null) {
      // The channel of the request counts only if it is on the user's own list. A question about a
      // channel does not read the project's other content.
      const channelIds = await this.access.listReadableChannelIds(user, workspaceId);
      return { channelIds: channelIds.filter((id) => id === channelId), projectIds: [] };
    }
    const inProject = projectId ?? undefined;
    const [channelIds, projectIds] = await Promise.all([
      this.access.listReadableChannelIds(user, workspaceId, inProject),
      this.access.listContentReadableProjectIds(user, workspaceId, inProject),
    ]);
    return { channelIds, projectIds };
  }
}

/** The question as the embedder takes it: trimmed, and cut without splitting a surrogate pair. */
function embeddable(question: string): string {
  const text = question.trim();
  if (text.length <= AI_EMBED_MAX_INPUT_CHARS) return text;
  const splitsPair = (text.codePointAt(AI_EMBED_MAX_INPUT_CHARS - 1) ?? 0) > 0xffff;
  return text.slice(0, AI_EMBED_MAX_INPUT_CHARS - (splitsPair ? 1 : 0));
}
