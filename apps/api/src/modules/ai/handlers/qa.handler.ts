import { Injectable, Logger } from '@nestjs/common';
import { AiResult } from '@app/contracts';
import { AI_KIND_OUTPUT_TOKENS } from '../ai-context-budget.js';
import { AiAfterAnswerError, AiEmbedNotConfiguredError } from '../ai-errors.js';
import { rootOf, spentTokens } from '../ai-failure.js';
import type { AiHandler, AiHandlerContext, AiHandlerOutput, AiReadScope } from '../ai-handler.js';
import { AiModelChain } from '../ai-model-chain.js';
import type { AiPriority } from '../ai-priority.js';
import type { AiTokens } from '../ai-requests.repository.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import { AiRetrievalService } from '../retrieval/ai-retrieval.service.js';
import { cleanAnswerText } from '../sources/ai-answer-text.js';
import { checkedCitations } from '../sources/ai-citations.js';
import { AiMessageSources, type AiSourceDoc } from '../sources/ai-message-sources.js';
import { AiTaskSources } from '../sources/ai-task-sources.js';
import { untilAborted } from '../until-aborted.js';
import {
  AI_NOT_ENOUGH_TEXT,
  buildQaPrompt,
  isQaCandidate,
  type QaAnswer,
  qaAnswerSchema,
} from './qa.prompt.js';

/** Nothing that was found can be read any more, so there is nothing to ask a model about. */
class NoSourcesError extends Error {}

type QaPrompt = ReturnType<typeof buildQaPrompt>;
type Language = keyof typeof AI_NOT_ENOUGH_TEXT;

/**
 * An answer to a question from the messages and tasks (UL-391) its author may read (UL-397). The
 * search gives ids; the texts are read by them right before each model is asked, so an edit, a deletion
 * or a lost channel or project counts until then. Of the answer only the numbers of those very sources
 * become citations.
 *
 * Whenever the data does not answer, the result is the same one (UL-398), so that nothing tells a
 * question about a closed channel from one about nothing.
 *
 * A question about a thread is searched in its whole channel, the chunks of its threads (UL-390)
 * included. Safe to run again from the start: a second run embeds the question and reads everything
 * anew.
 */
@Injectable()
export class QaHandler implements AiHandler {
  readonly kind = 'QA';
  private readonly logger = new Logger(QaHandler.name);

  constructor(
    private readonly retrieval: AiRetrievalService,
    private readonly sources: AiMessageSources,
    private readonly chain: AiModelChain,
    private readonly repository: AiSourcesRepository,
    private readonly tasks: AiTaskSources,
  ) {}

  async run(context: AiHandlerContext): Promise<AiHandlerOutput> {
    const { request, signal, deadlineAt, confirmAccess } = context;
    const { userId, workspaceId, question } = request;
    if (question === null) throw new Error(`AI request ${request.id}: it has no question`);
    // Read first: a failure here costs no paid answer.
    const locale = await untilAborted(signal, this.repository.findUserLocale(userId));
    const language = languageOf(locale, question);
    const found = await this.search(question, context);
    const hits = found.map(({ ids }) => ids);
    const sourceIds = [...new Set(hits.flat())];
    if (sourceIds.length === 0) return notEnough(language);
    const taskIds = found.flatMap(({ task, ids }) => (task ? ids : []));
    const messageIds = found.flatMap(({ task, ids }) => (task ? [] : ids));

    let prompt: QaPrompt | undefined;
    const prepare = async () => {
      const reader = { userId, workspaceId };
      const [messages, tasks] = await Promise.all([
        this.sources.read(reader, messageIds),
        this.tasks.read(reader, taskIds),
      ]);
      // In the order of the hits, whichever kind they are.
      const byId = new Map([...messages, ...tasks].map((doc) => [doc.ref.id, doc]));
      const docs = sourceIds.flatMap((id) => byId.get(id) ?? []);
      prompt = buildQaPrompt(question, docs, hits);
      // Access may have been lost while the sources were read.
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
        maxOutputTokens: AI_KIND_OUTPUT_TOKENS.QA,
        signal,
        beforeSend: () => untilAborted(signal, prepare()),
      });
    } catch (error) {
      // An earlier model of the chain may have been paid for.
      if (rootOf(error) instanceof NoSourcesError) {
        return notEnough(language, spentTokens(error));
      }
      throw error;
    }

    const { data, ...usage } = answer;
    try {
      if (!prompt) throw new Error('The model was asked without a prompt');
      return checkedAnswer(data, prompt, usage, language);
    } catch (cause) {
      throw new AiAfterAnswerError(usage, { cause });
    }
  }

  /** Of each hit that may become a source, the best first: the ids of its messages or its task. */
  private async search(
    question: string,
    { request, signal, confirmAccess }: AiHandlerContext,
  ): Promise<{ task: boolean; ids: string[] }[]> {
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
      return hits
        .filter(isQaCandidate)
        .map(({ sourceType, sourceId, messageIds }) =>
          sourceType === 'TASK'
            ? { task: true, ids: [sourceId] }
            : { task: false, ids: messageIds },
        );
    } catch (error) {
      if (error instanceof AiEmbedNotConfiguredError) {
        this.logger.warn(`AI request ${request.id}: questions need the EMBED_* variables`);
      }
      throw error;
    }
  }
}

/** The model's answer under the server's rules; nothing in it is trusted (OWASP LLM01). */
function checkedAnswer(
  data: QaAnswer,
  prompt: QaPrompt,
  usage: AiTokens,
  language: Language,
): AiHandlerOutput {
  // What the model wrote besides "no" may be a guess.
  if (!data.sufficient) return notEnough(language, usage);
  const { text, cited } = cleanAnswerText(data.answer, prompt);
  // A source the text names counts, whether the model listed it or not.
  const citations = checkedCitations([...data.citations, ...cited], prompt.byNumber);
  // An answer without a source is not shown.
  if (text === '' || citations.length === 0) return notEnough(language, usage);
  return {
    result: AiResult.parse({ text, sufficient: true, citations } satisfies AiResult),
    ...usage,
    readScope: readScopeOf(prompt.used),
  };
}

/** The account's language; when it has none, the one the question looks written in. */
function languageOf(locale: string | null, question: string): Language {
  if (locale === 'ru' || locale === 'en') return locale;
  return /(?=\p{L})\p{Script=Cyrillic}/u.test(question) ? 'ru' : 'en';
}

function notEnough(
  language: Language,
  usage: AiTokens = { model: null, tokensIn: 0, tokensOut: 0 },
): AiHandlerOutput {
  return {
    result: { text: AI_NOT_ENOUGH_TEXT[language], sufficient: false, citations: [] },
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
