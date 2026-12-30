import { Injectable } from '@nestjs/common';
import { type AiCatchup, AiResult } from '@app/contracts';
import { AI_KIND_OUTPUT_TOKENS } from '../ai-context-budget.js';
import { AiAfterAnswerError } from '../ai-errors.js';
import { rootOf, spentTokens } from '../ai-failure.js';
import type { AiHandler, AiHandlerContext, AiHandlerOutput } from '../ai-handler.js';
import { AiModelChain } from '../ai-model-chain.js';
import type { AiPriority } from '../ai-priority.js';
import { catchupAfterSeq } from '../ai-request-params.js';
import type { AiTokens } from '../ai-requests.repository.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import { cutText } from '../cut-text.js';
import { cleanAnswerText } from '../sources/ai-answer-text.js';
import { checkedCitations } from '../sources/ai-citations.js';
import { AiMessageSources } from '../sources/ai-message-sources.js';
import { untilAborted } from '../until-aborted.js';
import {
  AI_CATCHUP_MAX_MESSAGES,
  AI_CATCHUP_MAX_POINT_CHARS,
  AI_CATCHUP_MAX_POINTS,
  AI_NOTHING_MISSED_TEXT,
  buildCatchupPrompt,
  type CatchupAnswer,
  catchupAnswerSchema,
  type MissedDoc,
} from './catchup.prompt.js';
import { AI_NOT_ENOUGH_TEXT } from './qa.prompt.js';

/** Every missed message has gone since the first look, so there is nothing to ask a model about. */
class NoSourcesError extends Error {}

/** The channel of one request and the position in it. */
interface Place {
  userId: string;
  workspaceId: string;
  channelId: string;
  afterSeq: string;
}

interface Missed {
  /** All messages of other people, those a prompt cannot hold included. */
  total: number;
  /** Those that may be a source, the newest first, and after them the reader's own; none without one. */
  docs: MissedDoc[];
}

/**
 * What a reader missed in a channel (UL-405): the messages after a position go to the model, a list of
 * points comes back, each with the messages it was written from. The position comes from the client and
 * opens nothing: access is to the whole channel, checked before the claim and before each send.
 *
 * The reader's own messages are not missed: they go along as context, count nowhere, and no point
 * stands on them alone.
 *
 * As for `QaHandler`, the texts are read right before each model is asked. With nothing
 * missed to read no model is asked at all. Safe to run again from the start.
 */
@Injectable()
export class CatchupHandler implements AiHandler {
  readonly kind = 'CATCHUP';

  constructor(
    private readonly repository: AiSourcesRepository,
    private readonly sources: AiMessageSources,
    private readonly chain: AiModelChain,
  ) {}

  async run({
    request,
    signal,
    deadlineAt,
    confirmAccess,
  }: AiHandlerContext): Promise<AiHandlerOutput> {
    const { userId, workspaceId, channelId } = request;
    const afterSeq = catchupAfterSeq(request);
    // Stored by an api from before the position. The reader's pointer has moved since, so taking it
    // now could say that nothing was missed; asking again is honest.
    if (channelId === null || afterSeq === null) {
      throw new Error(`AI request ${request.id}: a catch-up needs a channel and a position`);
    }
    const place: Place = { userId, workspaceId, channelId, afterSeq };
    // Read first: a failure here costs no paid answer.
    const locale = await untilAborted(signal, this.repository.findUserLocale(userId));
    const language = locale === 'ru' ? 'ru' : 'en';

    let missed = await untilAborted(signal, this.read(place));
    if (missed.docs.length === 0) {
      // A channel that was just lost gives no messages either, and that is not "nothing missed".
      await untilAborted(signal, confirmAccess());
      return nothingToSay(place, missed, language);
    }
    let prompt: ReturnType<typeof buildCatchupPrompt> | undefined;
    const prepare = async () => {
      missed = await this.read(place);
      prompt = buildCatchupPrompt(missed.docs);
      // The last, as it ends with the switch from memory: nothing waits between it and the send. It
      // asks for the one channel every source is from, so it holds for the texts just read.
      await confirmAccess();
      if (prompt.used.length === 0) throw new NoSourcesError();
    };
    let answer;
    try {
      answer = await this.chain.chat({
        messages: () => prompt?.messages ?? [],
        schema: catchupAnswerSchema,
        schemaName: 'catchup',
        priority: request.priority as AiPriority,
        askedAt: request.createdAt,
        deadlineAt,
        maxOutputTokens: AI_KIND_OUTPUT_TOKENS.CATCHUP,
        signal,
        beforeSend: () => untilAborted(signal, prepare()),
      });
    } catch (error) {
      // An earlier model of the chain may have been paid for.
      if (rootOf(error) instanceof NoSourcesError) {
        return nothingToSay(place, missed, language, spentTokens(error));
      }
      throw error;
    }

    const { data, ...usage } = answer;
    try {
      if (!prompt) throw new Error('The model was asked without a prompt');
      const { text, citations } = checkedPoints(data, prompt);
      const sufficient = text !== '';
      return {
        result: AiResult.parse({
          text: sufficient ? text : AI_NOT_ENOUGH_TEXT[language],
          sufficient,
          citations,
          catchup: coverage(place, missed, prompt.used),
        } satisfies AiResult),
        ...usage,
        readScope: readScopeOf(place),
      };
    } catch (cause) {
      throw new AiAfterAnswerError(usage, { cause });
    }
  }

  /** The texts last: `read` checks access and leaves out what was deleted since the ids were listed. */
  private async read({ userId, workspaceId, channelId, afterSeq }: Place): Promise<Missed> {
    const { total, messages } = await this.repository.findMissedMessages(
      userId,
      channelId,
      BigInt(afterSeq),
      AI_CATCHUP_MAX_MESSAGES,
    );
    const docs = await this.sources.read(
      { userId, workspaceId },
      messages.map(({ id }) => id),
    );
    const byId = new Map(docs.map((doc) => [doc.ref.id, doc]));
    const found = messages.flatMap(({ id, ...place }) => {
      const doc = byId.get(id);
      return doc ? [{ ...doc, ...place }] : [];
    });
    return { total, docs: found.some(({ own }) => !own) ? found : [] };
  }
}

/** The points under the server's rules; nothing in them is trusted (OWASP LLM01). */
function checkedPoints(
  { points }: CatchupAnswer,
  { byNumber, used }: ReturnType<typeof buildCatchupPrompt>,
): Pick<AiResult, 'text' | 'citations'> {
  const missed = new Set<string | undefined>(used.flatMap(({ own, ref }) => (own ? [] : [ref.id])));
  const kept = points
    .map(({ text, sources }) => ({
      text: pointText(text),
      citations: checkedCitations(sources, byNumber),
    }))
    // A point nobody can check is not shown, nor one that tells the reader only what they wrote.
    .filter(
      ({ text, citations }) =>
        text !== '' && citations.some(({ sourceId }) => missed.has(sourceId)),
    )
    .slice(0, AI_CATCHUP_MAX_POINTS);
  return {
    text: kept
      .map(
        ({ text, citations }) => `- ${text} ${citations.map(({ n }) => `[${String(n)}]`).join('')}`,
      )
      .join('\n'),
    citations: checkedCitations(
      kept.flatMap(({ citations }) => citations.map(({ n }) => n)),
      byNumber,
    ),
  };
}

/** For the text of a point no marker and no address is known: the server writes the marks itself. */
const NO_SOURCES = { byNumber: new Map<never, never>(), used: [] };

/** What would open a list, a quote or a heading inside the item of the list. */
const BLOCK_MARKS = /^(?:(?:[-*+>]|#{1,6}|\d{1,2}[.)])(?: |$))+/;

/** One line without a link, an address or a marker. */
function pointText(text: string): string {
  const clean = (part: string) =>
    // After the cleaning, which reads code and links by the line and turns entities into characters.
    cleanAnswerText(part, NO_SOURCES, { inAppLinks: false }).text.replace(/\s+/g, ' ');
  // Twice: the cut may leave half a code span.
  return clean(cutText(clean(text), AI_CATCHUP_MAX_POINT_CHARS))
    .replace(BLOCK_MARKS, '')
    .trim();
}

/** `used`: the sources of the prompt, oldest first. */
function coverage(
  { afterSeq }: Place,
  { total }: Missed,
  used: readonly Pick<MissedDoc, 'seq' | 'own'>[],
): AiCatchup {
  const covered = used.filter(({ own }) => !own);
  return {
    afterSeq,
    toSeq: String(covered.at(-1)?.seq ?? afterSeq),
    // Counted beside the list, not in one snapshot with it.
    missed: Math.max(total, covered.length),
    covered: covered.length,
  };
}

/**
 * The outcome without an answer: nothing was missed, or nothing of it has a text for a model (files
 * only, messages about pull requests).
 */
function nothingToSay(
  place: Place,
  missed: Missed,
  language: keyof typeof AI_NOTHING_MISSED_TEXT,
  usage: AiTokens = { model: null, tokensIn: 0, tokensOut: 0 },
): AiHandlerOutput {
  const text = missed.total === 0 ? AI_NOTHING_MISSED_TEXT : AI_NOT_ENOUGH_TEXT;
  return {
    result: {
      text: text[language],
      sufficient: false,
      citations: [],
      catchup: coverage(place, missed, []),
    },
    ...usage,
    readScope: readScopeOf(place),
  };
}

/** Also without a source: the counts tell of the channel too. */
const readScopeOf = ({ channelId }: Place) => ({ channelIds: [channelId], projectIds: [] });
