// The worker side of the assistant for the specs about access (UL-416, UL-424).
import { randomUUIDv7 } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { AccessService } from '../../../src/core/access/access.service.js';
import { MetricsService } from '../../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../../src/core/queue/queue-names.js';
import { RealtimePublisher } from '../../../src/core/realtime/realtime-publisher.js';
import { SettingsService } from '../../../src/core/settings/settings.service.js';
import type { AiCancelBus } from '../../../src/modules/ai/ai-cancel.bus.js';
import { AiEmbedder, storedModelName } from '../../../src/modules/ai/ai-embedder.js';
import { AiGenerateProcessor } from '../../../src/modules/ai/ai-generate.processor.js';
import type { AiModelBreaker } from '../../../src/modules/ai/ai-model-breaker.js';
import { AiModelChain } from '../../../src/modules/ai/ai-model-chain.js';
import {
  AiModelChainRepository,
  type ChainModel,
} from '../../../src/modules/ai/ai-model-chain.repository.js';
import { AiProvider } from '../../../src/modules/ai/ai-provider.js';
import { noModelRests } from '../../../src/modules/ai/ai-model-rest.testing.js';
import { ownProvidersStub } from '../../../src/modules/ai/ai-own-provider.testing.js';
import { AiRequestsRepository } from '../../../src/modules/ai/ai-requests.repository.js';
import { AiScopeAccess } from '../../../src/modules/ai/ai-scope-access.js';
import { AiSourcesRepository } from '../../../src/modules/ai/ai-sources.repository.js';
import { AiTokenBudget } from '../../../src/modules/ai/ai-token-budget.js';
import { CatchupHandler } from '../../../src/modules/ai/handlers/catchup.handler.js';
import { QaHandler } from '../../../src/modules/ai/handlers/qa.handler.js';
import { TaskDraftsHandler } from '../../../src/modules/ai/handlers/task-drafts.handler.js';
import { ProviderGate } from '../../../src/modules/ai/provider-gate.js';
import { AiRetrievalRepository } from '../../../src/modules/ai/retrieval/ai-retrieval.repository.js';
import { AiRetrievalService } from '../../../src/modules/ai/retrieval/ai-retrieval.service.js';
import { AiDecisionSources } from '../../../src/modules/ai/sources/ai-decision-sources.js';
import { AiMessageSources } from '../../../src/modules/ai/sources/ai-message-sources.js';
import { AiTaskSources } from '../../../src/modules/ai/sources/ai-task-sources.js';
import { StandupSummarizeProcessor } from '../../../src/modules/standups/standup-summarize.processor.js';
import { StandupSummaryRepository } from '../../../src/modules/standups/standup-summary.repository.js';
import type { PrismaClient } from '../../../src/generated/prisma/client.js';
import type { FakeChat } from '../../fixtures/fake-chat.js';
import { fakeEmbedding, type FakeEmbeddings } from '../../fixtures/fake-embeddings.js';

/** The model that is asked when none is switched on. */
export const CHAT_MODEL = 'fake-model';
const EMBED_MODEL = 'fake-embed';

export interface AiWorkerOptions {
  app: INestApplication;
  prisma: PrismaClient;
  model: FakeChat;
  embeddings: FakeEmbeddings;
  /** Runs once the model's slot is taken: after the question, before what is sent is read. */
  onSlot?: () => Promise<unknown>;
  /** The models that are switched on. With none the chain asks the env model alone. */
  switchedOn?: () => readonly string[];
}

/**
 * The worker's own handlers and processors before a fake provider, on the services of `app`: what
 * they send, store and refuse is real, only the providers, the events and the lists of models are not.
 */
export function aiWorkers({ app, prisma: client, model, embeddings, ...rest }: AiWorkerOptions) {
  const { onSlot = () => Promise.resolve(), switchedOn = () => [] } = rest;
  const prisma = client as unknown as PrismaService;
  const access = app.get(AccessService);
  const settings = app.get(SettingsService);
  const gate = app.get(ProviderGate);
  const budget = app.get(AiTokenBudget);
  const gateOfChat = {
    acquire: async (...args: Parameters<ProviderGate['acquire']>) => {
      const slot = await gate.acquire(...args);
      await onSlot();
      return slot;
    },
    settle: gate.settle.bind(gate),
    succeeded: gate.succeeded.bind(gate),
    throttled: gate.throttled.bind(gate),
  };
  const models = {
    list: () =>
      Promise.resolve(switchedOn().map((modelId): ChainModel => ({ provider: 'fake', modelId }))),
  };
  // Keeps no model back: when it does is for ai-model-chain.int-spec.ts.
  const breaker = {
    enter: () => Promise.resolve({ state: 'closed' }),
    failed: () => Promise.resolve('closed'),
    succeeded: () => Promise.resolve('closed'),
    release: () => Promise.resolve(),
  };
  const chain = new AiModelChain(
    new AiProvider(
      { baseURL: model.baseURL, apiKey: 'int-test-key', defaultModel: CHAT_MODEL },
      gateOfChat,
    ),
    models as unknown as AiModelChainRepository,
    breaker as unknown as AiModelBreaker,
    ownProvidersStub(),
  );
  const embedder = new AiEmbedder(
    {
      ...{ baseURL: embeddings.baseUrl, apiKey: 'int-test-key', model: EMBED_MODEL, batchSize: 10 },
      limits: { rpm: 100, rpd: 10_000, backgroundShare: 0.8 },
    },
    gate,
  );
  const rows = new AiSourcesRepository(prisma);
  const messages = new AiMessageSources(rows, access);
  const requests = new AiRequestsRepository(prisma);
  const retrieval = new AiRetrievalService(access, new AiRetrievalRepository(prisma), embedder);
  return {
    /** The search of a question, as its handler asks it. */
    retrieval,
    requests: new AiGenerateProcessor(
      requests,
      new AiScopeAccess(requests, access),
      { publish: () => undefined } as unknown as RealtimePublisher,
      {} as AiCancelBus,
      [
        new QaHandler(
          retrieval,
          messages,
          chain,
          rows,
          new AiTaskSources(rows, access),
          new AiDecisionSources(rows, access),
        ),
        new CatchupHandler(rows, messages, chain),
        new TaskDraftsHandler(rows, chain),
      ],
      gate,
      new MetricsService(),
      settings,
      budget,
      noModelRests,
    ),
    summaries: new StandupSummarizeProcessor(
      new StandupSummaryRepository(prisma),
      access,
      chain,
      gate,
      settings,
      budget,
      { publishToPeople: () => Promise.resolve() } as unknown as RealtimePublisher,
      app.get<Queue>(getQueueToken(QUEUES.standupSummarize)),
    ),
  };
}

export interface IndexedChunk {
  workspaceId: string;
  projectId: string | null;
  channelId: string | null;
  sourceType: string;
  sourceId: string;
  windowSeq?: number;
  messageIds?: readonly string[];
  content: string;
  /** The question whose vector the chunk has: it is the nearest to that one. */
  question: string;
}

/** A row of the search index, as the indexer stores it for the embedder of {@link aiWorkers}. */
export async function insertChunk(
  prisma: PrismaClient,
  embeddings: FakeEmbeddings,
  { windowSeq = 0, messageIds = [], ...chunk }: IndexedChunk,
): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO ai_chunks (id, source_type, source_id, window_seq, workspace_id, project_id,
                           channel_id, message_ids, content, content_hash, model,
                           source_updated_at, embedding)
    VALUES (${randomUUIDv7()}::uuid, ${chunk.sourceType}::text::ai_chunk_source,
            ${chunk.sourceId}::uuid, ${windowSeq}, ${chunk.workspaceId}::uuid,
            ${chunk.projectId}::uuid, ${chunk.channelId}::uuid, ${[...messageIds]}::uuid[],
            ${chunk.content}, 'hash',
            ${storedModelName({ model: EMBED_MODEL, baseURL: embeddings.baseUrl })}, now(),
            ${`[${fakeEmbedding(chunk.question).join(',')}]`}::vector)`;
}
