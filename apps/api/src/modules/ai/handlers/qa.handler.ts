import { Injectable, Logger } from '@nestjs/common';
import { AiResult } from '@app/contracts';
import { AiAfterAnswerError, AiEmbedNotConfiguredError } from '../ai-errors.js';
import { rootOf, spentTokens } from '../ai-failure.js';
import type { AiHandler, AiHandlerContext, AiHandlerOutput, AiReadScope } from '../ai-handler.js';
import { AiModelChain } from '../ai-model-chain.js';
import type { AiPriority } from '../ai-priority.js';
import type { AiTokens } from '../ai-requests.repository.js';
import { AiRetrievalService } from '../retrieval/ai-retrieval.service.js';
import { cleanAnswerText } from '../sources/ai-answer-text.js';
import { checkedCitations } from '../sources/ai-citations.js';
import { AiMessageSources, type AiSourceDoc } from '../sources/ai-message-sources.js';
import { untilAborted } from '../until-aborted.js';
import { AI_NOT_ENOUGH_TEXT, buildQaPrompt, type QaAnswer, qaAnswerSchema } from './qa.prompt.js';

/** A short answer, and what a reasoning model spends before it. */
const MAX_OUTPUT_TOKENS = 3_000;

/** Nothing that was found can be read any more, so there is nothing to ask a model about. */
class NoSourcesError extends Error {}

type QaPrompt = ReturnType<typeof buildQaPrompt>;

/**
 * An answer to a question from the messages its author may read (UL-397). The search gives ids; the
 * texts are read by them right before each model is asked, so an edit, a deletion or a lost channel
 * counts until then. Of the answer only the numbers of those very sources become citations.
 *
 * A question about a thread is searched in its whole channel: the index knows no threads yet. Safe
 * to run again from the start: a second run embeds the question and reads everything anew.
 */
@Injectable()
export class QaHandler implements AiHandler {
  readonly kind = 'QA';
  private readonly logger = new Logger(QaHandler.name);

  constructor(
    private readonly retrieval: AiRetrievalService,
    private readonly sources: AiMessageSources,
    private readonly chain: AiModelChain,
  ) {}

  async run(context: AiHandlerContext): Promise<AiHandlerOutput> {
    const { request, signal, deadlineAt, confirmAccess } = context;
    const { userId, workspaceId, question } = request;
    if (question === null) throw new Error(`AI request ${request.id}: it has no question`);
    const messageIds = await this.search(question, context);
    if (messageIds.length === 0) return notEnough();

    let prompt: QaPrompt | undefined;
    const prepare = async () => {
      const docs = await this.sources.read({ userId, workspaceId }, messageIds);
      prompt = buildQaPrompt(question, docs);
      // Access may have been lost while the messages were read.
      await this.retrieval.confirmReadable(userId, workspaceId, prompt.used);
      // The last, as it ends with the switch from memory: nothing waits between it and the send.
      await confirmAccess();
      if (prompt.used.length === 0) throw new NoSourcesError();
    };
    let answer;
    try {
      answer = await this.chain.chat({
        messages: () => prompt?.messages ?? [],
        schema: qaAnswerSchema,
        schemaName: 'qa_answer',
        priority: request.priority as AiPriority,
        askedAt: request.createdAt,
        deadlineAt,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        signal,
        beforeSend: () => untilAborted(signal, prepare()),
      });
    } catch (error) {
      // An earlier model of the chain may have been paid for.
      if (rootOf(error) instanceof NoSourcesError) return notEnough(spentTokens(error));
      throw error;
    }

    const { data, ...usage } = answer;
    try {
      if (!prompt) throw new Error('The model was asked without a prompt');
      return checkedAnswer(data, prompt, usage);
    } catch (cause) {
      throw new AiAfterAnswerError(usage.model, usage.tokensIn, usage.tokensOut, { cause });
    }
  }

  /** The messages nearest to the question, the nearest first. */
  private async search(
    question: string,
    { request, signal, confirmAccess }: AiHandlerContext,
  ): Promise<string[]> {
    try {
      const hits = await untilAborted(
        signal,
        this.retrieval.search({
          userId: request.userId,
          scope: request,
          question,
          confirmSend: confirmAccess,
          signal,
        }),
      );
      return hits.flatMap(({ messageIds }) => messageIds);
    } catch (error) {
      if (error instanceof AiEmbedNotConfiguredError) {
        this.logger.warn(`AI request ${request.id}: questions need the EMBED_* variables`);
      }
      throw error;
    }
  }
}

/** The model's answer under the server's rules; nothing in it is trusted (OWASP LLM01). */
function checkedAnswer(data: QaAnswer, prompt: QaPrompt, usage: AiTokens): AiHandlerOutput {
  const { text, cited } = cleanAnswerText(data.answer, prompt);
  if (text === '') return notEnough(usage);
  return {
    result: AiResult.parse({
      text,
      sufficient: data.sufficient,
      // A source the text names counts, whether the model listed it or not.
      citations: checkedCitations([...data.citations, ...cited], prompt.byNumber),
    } satisfies AiResult),
    ...usage,
    readScope: readScopeOf(prompt.used),
  };
}

function notEnough(usage: AiTokens = { model: null, tokensIn: 0, tokensOut: 0 }): AiHandlerOutput {
  return {
    result: { text: AI_NOT_ENOUGH_TEXT, sufficient: false, citations: [] },
    ...usage,
    readScope: { channelIds: [], projectIds: [] },
  };
}

/** A project counts only for a source without a channel: the rule of `isReadableHit`. */
function readScopeOf(docs: readonly AiSourceDoc[]): AiReadScope {
  const channelIds = docs.flatMap(({ channelId }) => channelId ?? []);
  const projectIds = docs.flatMap(({ channelId, projectId }) =>
    channelId === null && projectId !== null ? [projectId] : [],
  );
  return { channelIds: [...new Set(channelIds)], projectIds: [...new Set(projectIds)] };
}
