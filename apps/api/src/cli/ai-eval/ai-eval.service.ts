import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpException, Injectable } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import type { AiRequest } from '@app/contracts';
import { type AuditActor } from '../../core/audit/audit.service.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import { AiCancelBus } from '../../modules/ai/ai-cancel.bus.js';
import { AiEmbedder } from '../../modules/ai/ai-embedder.js';
import { AiGenerateProcessor } from '../../modules/ai/ai-generate.processor.js';
import { AiModelChain } from '../../modules/ai/ai-model-chain.js';
import type { AiGenerateJob } from '../../modules/ai/ai-priority.js';
import { AiRequestsRepository } from '../../modules/ai/ai-requests.repository.js';
import { AiRequestsService } from '../../modules/ai/ai-requests.service.js';
import { AiScopeAccess } from '../../modules/ai/ai-scope-access.js';
import { AiSourcesRepository } from '../../modules/ai/ai-sources.repository.js';
import { aiSwitchNow } from '../../modules/ai/ai-switch.js';
import { AiTokenBudget } from '../../modules/ai/ai-token-budget.js';
import { ProviderGate } from '../../modules/ai/provider-gate.js';
import { QaHandler } from '../../modules/ai/handlers/qa.handler.js';
import { AI_QA_MAX_DISTANCE } from '../../modules/ai/handlers/qa.prompt.js';
import {
  type AiRetrievalRequest,
  AiRetrievalService,
} from '../../modules/ai/retrieval/ai-retrieval.service.js';
import type { AiRetrievalHit } from '../../modules/ai/retrieval/ai-retrieval.repository.js';
import { AiMessageSources } from '../../modules/ai/sources/ai-message-sources.js';
import type { CliOutput } from '../run-cli.js';
import { EVAL_MESSAGES, EVAL_SCOPE } from './ai-eval-data.js';
import { EVAL_SLUG, evalUserId } from './ai-eval-ids.js';
import { AiEvalRepository } from './ai-eval.repository.js';
import {
  type EvalObserved,
  evalPassed,
  evalReport,
  hasUnreadableCitations,
  type RawAnswer,
  scoreQuestion,
} from './ai-eval-score.js';
import { EVAL_QUESTIONS, type EvalQuestion } from './fixtures/ai-eval-questions.js';

/**
 * The longest one question waits for the provider's limit. Under the two minutes after which the
 * sweep of the worker takes a queued row without a job for lost and queues it itself.
 */
const MAX_GATE_WAIT_MS = 60_000;

/** What one run of the handler showed, filled by the wrappers around its search and its model. */
interface Seen {
  hits: string[];
  unreadable: boolean;
}

/** The ids the handler takes from its search: the rule of `QaHandler`. */
const usedIds = (hits: readonly AiRetrievalHit[]): string[] => [
  ...new Set(
    hits
      .filter(({ distance }) => !(distance > AI_QA_MAX_DISTANCE))
      .flatMap(({ messageIds }) => messageIds),
  ),
];

/**
 * `ai eval` (UL-400): the reference questions, each asked as its user. The whole path is that of
 * `POST /ai/requests` (scope access, daily budget, limit of ten minutes) and of the worker's own
 * processor and QA handler; only the queue is left out, so that this process runs the job and can
 * note what was found and how the model cited. Ids and yes or no are printed, never a text.
 */
@Injectable()
export class AiEvalService {
  private readonly models = new Set<string>();
  private readonly tokens = { in: 0, out: 0 };

  constructor(
    private readonly repository: AiEvalRepository,
    private readonly requests: AiRequestsService,
    private readonly requestRows: AiRequestsRepository,
    private readonly scopeAccess: AiScopeAccess,
    private readonly publisher: RealtimePublisher,
    private readonly cancelBus: AiCancelBus,
    private readonly gate: ProviderGate,
    private readonly metrics: MetricsService,
    private readonly settings: SettingsService,
    private readonly budget: AiTokenBudget,
    private readonly retrieval: AiRetrievalService,
    private readonly sources: AiMessageSources,
    private readonly sourceRows: AiSourcesRepository,
    private readonly chain: AiModelChain,
    private readonly embedder: AiEmbedder,
  ) {}

  /** The exit code: 0 passed, 1 refused or not passed. */
  async run(
    retrievalOnly: boolean,
    actor: Extract<AuditActor, { kind: 'cli' }>,
    output: CliOutput,
  ): Promise<number> {
    const refusal = await this.refusal();
    if (refusal !== null) {
      output.err(`error: ${refusal}`);
      return 1;
    }
    await this.repository.recordRun(actor, retrievalOnly ? 'ai_eval.retrieval' : 'ai_eval.run');
    const rows = [];
    for (const question of EVAL_QUESTIONS) {
      const observed = retrievalOnly ? await this.search(question) : await this.ask(question);
      rows.push(scoreQuestion(question, observed, retrievalOnly));
    }
    const models = [this.embedder.model ?? '-', ...this.models];
    for (const line of evalReport(rows, { retrievalOnly, models })) output.out(line);
    if (!retrievalOnly) {
      output.out(`Chat tokens: ${String(this.tokens.in)} in, ${String(this.tokens.out)} out`);
    }
    return evalPassed(rows, retrievalOnly) ? 0 : 1;
  }

  private async refusal(): Promise<string | null> {
    if (!(await this.repository.hasWorkspace())) {
      return `there is no workspace ${EVAL_SLUG}: run db:seed:ai-eval first`;
    }
    const { model } = this.embedder;
    if (model === null) return 'the EMBED_* variables are not set';
    // Without the private channel in the index the access question would prove nothing.
    const indexed = await this.repository.indexedMessageIds(model);
    const missing = EVAL_MESSAGES.filter(({ seq, id }) => seq !== null && !indexed.has(id)).length;
    return missing === 0
      ? null
      : `${String(missing)} messages of ${EVAL_SLUG} are not in the index of this embedding model: run ai reindex-channel and wait for the worker`;
  }

  private async search(question: EvalQuestion): Promise<EvalObserved> {
    const userId = evalUserId(question.asUser);
    const observed: EvalObserved = { hits: [], answer: null, unreadable: false, error: null };
    try {
      const scope = await this.scopeAccess.resolve(userId, EVAL_SCOPE);
      const hits = await this.retrieval.search({
        userId,
        scope,
        question: question.question,
        confirmSend: () => {
          if (aiSwitchNow(this.settings) !== 'on') throw new Error('AI is switched off');
          return Promise.resolve();
        },
      });
      return { ...observed, hits: usedIds(hits) };
    } catch (error) {
      return { ...observed, error: errorLabel(error) };
    }
  }

  private async ask(question: EvalQuestion): Promise<EvalObserved> {
    const userId = evalUserId(question.asUser);
    const seen: Seen = { hits: [], unreadable: false };
    let request: AiRequest;
    try {
      const created = await this.requests.createRequest(
        {
          kind: 'QA',
          scope: EVAL_SCOPE,
          question: question.question,
          clientRequestId: randomUUID(),
        },
        userId,
      );
      request = await this.process(created.id, userId, this.processor(seen));
    } catch (error) {
      return { ...seen, answer: null, error: errorLabel(error) };
    }
    const { result, status, error } = request;
    if (result === null) return { ...seen, answer: null, error: error?.code ?? status };
    const cited = result.citations.map((citation) =>
      // A citation its author cannot open counts as a wrong one.
      citation.state === 'AVAILABLE' ? citation.sourceId : `closed:${String(citation.n)}`,
    );
    return { ...seen, answer: { sufficient: result.sufficient, cited }, error: null };
  }

  /** The worker's processor over its handler, with the search and the model listened to. */
  private processor(seen: Seen): AiGenerateProcessor {
    const retrieval = {
      search: async (request: AiRetrievalRequest) => {
        const hits = await this.retrieval.search(request);
        seen.hits = usedIds(hits);
        return hits;
      },
      confirmReadable: this.retrieval.confirmReadable.bind(this.retrieval),
    };
    const chain = {
      chat: async (options: Parameters<AiModelChain['chat']>[0]) => {
        const answer = await this.chain.chat(options);
        this.models.add(answer.model);
        this.tokens.in += answer.tokensIn;
        this.tokens.out += answer.tokensOut;
        seen.unreadable = hasUnreadableCitations(answer.data as RawAnswer);
        return answer;
      },
    };
    const handler = new QaHandler(
      retrieval as unknown as AiRetrievalService,
      this.sources,
      chain as unknown as AiModelChain,
      this.sourceRows,
    );
    return new AiGenerateProcessor(
      this.requestRows,
      this.scopeAccess,
      this.publisher,
      this.cancelBus,
      [handler],
      this.gate,
      this.metrics,
      this.settings,
      this.budget,
    );
  }

  /** Runs the job here, as BullMQ would: a second attempt, and a wait while the limit is spent. */
  private async process(
    requestId: string,
    userId: string,
    processor: AiGenerateProcessor,
  ): Promise<AiRequest> {
    let data: AiGenerateJob = { requestId };
    let attemptsMade = 0;
    let waited = 0;
    for (;;) {
      let wakeAt = 0;
      try {
        await processor.process({
          data,
          attemptsMade,
          opts: { attempts: 2 },
          updateData: (next: AiGenerateJob) => {
            data = next;
            return Promise.resolve();
          },
          moveToDelayed: (until: number) => {
            wakeAt = until;
            return Promise.resolve();
          },
        } as unknown as Job<AiGenerateJob>);
        break;
      } catch (error) {
        if (error instanceof DelayedError) {
          const wait = Math.max(0, wakeAt - Date.now());
          waited += wait;
          if (waited > MAX_GATE_WAIT_MS) {
            await this.requests.cancelRequest(requestId, userId);
            break;
          }
          await sleep(wait);
        } else if (attemptsMade === 0) {
          attemptsMade = 1;
          await sleep(2_000);
        } else {
          throw error;
        }
      }
    }
    return this.requests.getRequest(requestId, userId);
  }
}

/** A code or a class name: a provider's message may repeat the prompt. */
function errorLabel(error: unknown): string {
  if (error instanceof HttpException) {
    const body = error.getResponse();
    if (typeof body === 'object' && 'code' in body) return String(body.code);
    return String(error.getStatus());
  }
  return error instanceof Error ? error.constructor.name : 'error';
}
