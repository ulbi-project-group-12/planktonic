// UL-254: the api never processes jobs. @nestjs/bullmq starts a BullMQ Worker for every provider
// that is a `@Processor` class (they all extend WorkerHost), so the rule is "no WorkerHost provider
// in AppModule, every processor in WorkerModule". Both modules are compiled for real; their Redis
// (127.0.0.1:1 in vitest.config.ts) is unreachable and nothing waits on it.
import { WorkerHost } from '@nestjs/bullmq';
import { DiscoveryModule, DiscoveryService } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { AppModule } from './app.module.js';
import { OUTBOX_EVENTS } from './core/outbox/outbox-events.js';
import { QUEUES } from './core/queue/queue-names.js';
import { PresenceConnection } from './core/realtime/presence/presence.connection.js';
import { AccountLetterProcessor } from './modules/admin/account-letter.processor.js';
import { AiGenerateProcessor } from './modules/ai/ai-generate.processor.js';
import { AI_HANDLERS, type AiHandler } from './modules/ai/ai-handler.js';
import { AiEmbedder } from './modules/ai/ai-embedder.js';
import { AiProvider } from './modules/ai/ai-provider.js';
import { AI_INDEX_JOBS, type AiIndexJobHandler } from './modules/ai/index/ai-index-job.js';
import { AiIndexProcessor } from './modules/ai/index/ai-index.processor.js';
import { AiCatalogSyncProcessor } from './modules/ai/catalog/ai-catalog-sync.processor.js';
import { AiRequestSweepProcessor } from './modules/ai/sweep/ai-request-sweep.processor.js';
import { ExpiredLinksSweepProcessor } from './modules/auth/expired-links/expired-links-sweep.processor.js';
import { TwoFactorRecoveryProcessor } from './modules/auth/two-factor/two-factor-recovery.processor.js';
import { OutboxRelayProcessor } from './core/outbox/outbox-relay.processor.js';
import { FilePreviewProcessor } from './modules/files/file-preview.processor.js';
import { FileSweepProcessor } from './modules/files/file-sweep.processor.js';
import { GithubWebhookProcessor } from './modules/github/github-webhook.processor.js';
import { MentionNotificationProcessor } from './modules/notifications/mention-notification.processor.js';
import { NotificationDeliveryProcessor } from './modules/notifications/delivery/notification-delivery.processor.js';
import { TelegramSendProcessor } from './modules/notifications/delivery/telegram-send.processor.js';
import { ThreadDigestProcessor } from './modules/notifications/thread-digest.processor.js';
import { PushLateProcessor, PushMessageProcessor } from './modules/push/push-message.processor.js';
import { QueueDebugProcessor } from './modules/queue-debug/queue-debug.processor.js';
import { RetentionSweepProcessor } from './modules/retention/retention-sweep.processor.js';
import { ScheduledMessagesProcessor } from './modules/scheduled-messages/scheduled-messages.processor.js';
import { StandupRemindProcessor } from './modules/standups/standup-remind.processor.js';
import { StandupSummarizeProcessor } from './modules/standups/standup-summarize.processor.js';
import { TaskAssignedProcessor } from './modules/tasks/task-assigned.processor.js';
import { TaskBlockedProcessor } from './modules/tasks/task-blocked.processor.js';
import { TaskDeadlineProcessor } from './modules/tasks/task-deadline.processor.js';
import { TaskDueSoonProcessor } from './modules/tasks/task-due-soon.processor.js';
import { VoiceRevocationProcessor } from './modules/voice/voice-revocation.processor.js';
import { AiProviderCheckProcessor } from './modules/ai/ai-provider-check.processor.js';
import { WorkerModule } from './worker.module.js';

const opened: TestingModule[] = [];

async function processorsOf(root: object): Promise<unknown[]> {
  const moduleRef = await Test.createTestingModule({
    imports: [root as never, DiscoveryModule],
  }).compile();
  opened.push(moduleRef);
  return moduleRef
    .get(DiscoveryService)
    .getProviders()
    .map((wrapper) => wrapper.metatype)
    .filter(
      (metatype): metatype is new (...args: never[]) => unknown =>
        typeof metatype === 'function' && metatype.prototype instanceof WorkerHost,
    );
}

afterEach(async () => {
  for (const moduleRef of opened.splice(0)) await moduleRef.close();
});

describe('processor registration', () => {
  it('registers no processor in AppModule, so the api never takes a job', async () => {
    expect(await processorsOf(AppModule)).toEqual([]);
  });

  it('registers the processors in WorkerModule', async () => {
    expect(await processorsOf(WorkerModule)).toEqual([
      QueueDebugProcessor,
      TaskAssignedProcessor,
      TaskBlockedProcessor,
      TaskDeadlineProcessor,
      TaskDueSoonProcessor,
      OutboxRelayProcessor,
      FilePreviewProcessor,
      FileSweepProcessor,
      ExpiredLinksSweepProcessor,
      RetentionSweepProcessor,
      AiCatalogSyncProcessor,
      StandupRemindProcessor,
      StandupSummarizeProcessor,
      ScheduledMessagesProcessor,
      TwoFactorRecoveryProcessor,
      VoiceRevocationProcessor,
      GithubWebhookProcessor,
      MentionNotificationProcessor,
      ThreadDigestProcessor,
      NotificationDeliveryProcessor,
      TelegramSendProcessor,
      PushMessageProcessor,
      PushLateProcessor,
      AiGenerateProcessor,
      AiIndexProcessor,
      AiProviderCheckProcessor,
      AiRequestSweepProcessor,
      AccountLetterProcessor,
    ]);
  });
});

// UL-724: the worker asks the api's presence keys whether a recipient is online.
it('reads presence in the worker, where an unreachable Redis is an error and not a hang', async () => {
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
  opened.push(moduleRef);

  const presence = moduleRef.get(PresenceConnection, { strict: false });
  await expect(presence.run((store) => store.online(['somebody']))).rejects.toThrow();
});

// UL-382: only the worker holds the LLM client and its key.
describe('AI provider registration', () => {
  async function providesAi(root: object, client: unknown): Promise<boolean> {
    const moduleRef = await Test.createTestingModule({
      imports: [root as never, DiscoveryModule],
    }).compile();
    opened.push(moduleRef);
    return moduleRef
      .get(DiscoveryService)
      .getProviders()
      .some((wrapper) => wrapper.token === client);
  }

  it.each([AiProvider, AiEmbedder])(
    'provides %o in WorkerModule and not in AppModule',
    async (client) => {
      expect(await providesAi(WorkerModule, client)).toBe(true);
      expect(await providesAi(AppModule, client)).toBe(false);
    },
  );

  it('registers the scenario handlers, one per kind', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    opened.push(moduleRef);

    const handlers = moduleRef.get<AiHandler[]>(AI_HANDLERS, { strict: false });
    expect(handlers.map(({ kind }) => kind)).toEqual(['TASKS', 'QA', 'CATCHUP']);
  });

  it('registers a handler for every job of the search index', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    opened.push(moduleRef);

    const handlers = moduleRef.get<AiIndexJobHandler[]>(AI_INDEX_JOBS, { strict: false });
    const jobs = Object.values(OUTBOX_EVENTS).flatMap(({ queue, job }) =>
      queue === QUEUES.aiIndex ? [job] : [],
    );
    expect(handlers.map(({ job }) => job).sort()).toEqual(jobs.sort());
  });
});
