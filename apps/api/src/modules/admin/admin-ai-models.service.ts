import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ConflictException,
  type HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  type AdminAiModel,
  type AdminAiModelsConflictResponse,
  AdminAiModelsConflictResponseSchema,
  type AdminAiModelsResponse,
  AiModelDisabledReason,
  errorMessage,
  fieldConflictIssue,
  type RefreshAiCatalogRequest,
  type RefreshAiCatalogResponse,
  type ReorderAdminAiModelsRequest,
  type SetAdminAiModelBreakerRequest,
  type UpdateAdminAiModelRequest,
  type ValidationErrorResponse,
} from '@app/contracts';
import type { Queue } from 'bullmq';
import { type AuditEntry, AuditService } from '../../core/audit/audit.service.js';
import { apiError, errorBody } from '../../core/errors/api-error.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import type { AiModel, Prisma } from '../../generated/prisma/client.js';
import {
  AiModelBreaker,
  BREAKER_MAX_OPEN_MS,
  type BreakerReading,
} from '../ai/ai-model-breaker.js';
import { CATALOG_PROVIDER } from '../ai/catalog/ai-catalog.repository.js';
import { AI_CATALOG_SYNC_JOB } from '../ai/catalog/ai-catalog-sync.processor.js';
import { untilAborted } from '../ai/until-aborted.js';
import { AdminAiModelsRepository } from './admin-ai-models.repository.js';
import { type AdminCaller, checkLockedCaller } from './admin-caller.js';
import { AdminUserActionsRepository } from './admin-user-actions.repository.js';

/** A queue that has never reached Redis would wait for it without an end. */
const QUEUE_TIMEOUT_MS = 5_000;

const UNKNOWN: BreakerReading = { state: 'unknown', cause: null, leftMs: null };

type ConflictCode = AdminAiModelsConflictResponse['code'];

/**
 * The models of the shared AI provider in the hands of a platform admin (UL-951). The chain
 * (`AiModelChain`) reads the switch and the order anew for each request, so a change needs no restart.
 * The own providers of workspaces are not among them.
 */
@Injectable()
export class AdminAiModelsService {
  private readonly logger = new Logger(AdminAiModelsService.name);

  constructor(
    private readonly models: AdminAiModelsRepository,
    private readonly actions: AdminUserActionsRepository,
    private readonly breaker: AiModelBreaker,
    private readonly audit: AuditService,
    @InjectQueue(QUEUES.aiCatalogSync) private readonly catalogSync: Queue,
  ) {}

  async list(): Promise<AdminAiModelsResponse> {
    const rows = (await this.models.list()).sort(byChain);
    const breakers = await this.breaker.read(rows);
    let place = 0;
    return {
      models: rows.map((row, i) => {
        const inChain = row.enabled && blockedBy(row) === null;
        return toView(row, inChain ? (place += 1) : null, breakers[i] ?? UNKNOWN);
      }),
    };
  }

  /**
   * Switches a model on or off. One that is already so is left alone, so a repeat after a lost answer
   * is safe. A model that comes on goes to the end: it never takes a place somebody gave to another.
   */
  async update(
    id: string,
    { enabled, expected, reason }: UpdateAdminAiModelRequest,
    caller: AdminCaller,
  ): Promise<AdminAiModelsResponse> {
    const conflict = await this.change(caller, async (tx, rows): Promise<ConflictCode | null> => {
      const model = rows.find((row) => row.id === id);
      if (!model) throw apiError(404, 'resource.not_found');
      if (model.enabled === enabled) return null;
      const before = { enabled: model.enabled, disabledReason: model.disabledReason };
      if (before.enabled !== expected.enabled || before.disabledReason !== expected.disabledReason)
        return 'request.conflict';
      if (enabled && blockedBy(model)) return 'admin.ai_model_unusable';

      const last = Math.max(0, ...rows.filter((row) => row.enabled).map((row) => row.priority));
      await this.models.update(tx, id, {
        enabled,
        disabledReason: null,
        updatedById: caller.userId,
        ...(enabled && { priority: last + 1 }),
      });
      await this.audit.record(tx, {
        ...entryOf(caller, reason, `ai_model.${enabled ? 'enable' : 'disable'}`),
        ...targetOf(model),
        before,
        after: { enabled, disabledReason: null },
      });
      return null;
    });
    return this.answer(conflict);
  }

  /** Puts the models that are switched on in this order. */
  async reorder(
    { ids, expectedIds, reason }: ReorderAdminAiModelsRequest,
    caller: AdminCaller,
  ): Promise<AdminAiModelsResponse> {
    const conflict = await this.change(caller, async (tx, rows): Promise<ConflictCode | null> => {
      const next = ids.flatMap((id) => rows.filter((row) => row.id === id));
      if (next.length < ids.length) throw unknownModel();
      const current = rows.filter((row) => row.enabled).sort(byChain);
      if (isSameOrder(current, ids)) return null;
      if (!isSameOrder(current, expectedIds)) return 'request.conflict';

      for (const [i, { id }] of next.entries()) {
        await this.models.update(tx, id, { priority: i + 1, updatedById: caller.userId });
      }
      await this.audit.record(tx, {
        ...entryOf(caller, reason, 'ai_model.reorder'),
        target: { type: 'ai_model_chain', id: CATALOG_PROVIDER },
        before: { order: current.map((row) => row.modelId) },
        after: { order: next.map((row) => row.modelId) },
      });
      return null;
    });
    return this.answer(conflict);
  }

  /**
   * Opens or closes the breaker of a model. Redis and the journal have no common commit, so the record
   * comes first and nothing happens without it. When Redis then does not confirm, or another admin was
   * quicker, a second record `ai_model.breaker_failed` names the first.
   */
  async setBreaker(
    id: string,
    { state, expectedManual, reason }: SetAdminAiModelBreakerRequest,
    caller: AdminCaller,
  ): Promise<AdminAiModelsResponse> {
    const model = await this.models.find(id);
    if (!model) throw apiError(404, 'resource.not_found');
    const [before] = await this.breaker.read([model]);
    if (!before || before.state === 'unknown') throw apiError(503, 'service.unavailable');
    if ((before.cause === 'manual') !== expectedManual) return this.answer('request.conflict');

    const after: BreakerReading =
      state === 'open'
        ? { state, cause: 'manual', leftMs: BREAKER_MAX_OPEN_MS }
        : { state, cause: null, leftMs: null };
    const entry = { ...entryOf(caller, reason, 'ai_model.breaker'), ...targetOf(model) };
    const requestAuditId = await this.recordFirst(caller, { ...entry, before, after });
    const outcome = await this.breaker.set(model, state, expectedManual);
    if (outcome === 'done') return this.list();
    await this.recordFailure({
      ...entry,
      action: 'ai_model.breaker_failed',
      meta: { ...entry.meta, requestAuditId, outcome },
    });
    if (outcome === 'changed') return this.answer('request.conflict');
    throw apiError(503, 'service.unavailable');
  }

  /**
   * Has the worker read the provider's catalog now: the api knows neither its address nor a key. While
   * one refresh waits or runs, a further one adds no job.
   */
  async refreshCatalog(
    { reason }: RefreshAiCatalogRequest,
    caller: AdminCaller,
  ): Promise<RefreshAiCatalogResponse> {
    const entry: AuditEntry = {
      ...entryOf(caller, reason, 'ai_catalog.refresh'),
      target: { type: 'ai_catalog', id: CATALOG_PROVIDER },
    };
    const jobId = await this.recordFirst(caller, entry);
    try {
      const job = await untilAborted(
        AbortSignal.timeout(QUEUE_TIMEOUT_MS),
        this.catalogSync.add(AI_CATALOG_SYNC_JOB, {}, { jobId, deduplication: { id: 'refresh' } }),
      );
      // BullMQ answers with the id of the job that is already there.
      return { queued: job.id === jobId };
    } catch (error) {
      this.logger.warn(`The catalog refresh was not queued: ${messageOf(error)}`);
      await this.recordFailure({
        ...entry,
        action: 'ai_catalog.refresh_failed',
        meta: { requestAuditId: jobId },
      });
      throw apiError(503, 'service.unavailable');
    }
  }

  /** One change of `ai_models` by an admin who still is one, with every model locked. */
  private change<T>(
    caller: AdminCaller,
    work: (tx: Prisma.TransactionClient, rows: AiModel[]) => Promise<T>,
  ): Promise<T> {
    return this.actions.transaction(async (tx) => {
      await checkLockedCaller(this.actions, tx, 'platform.settings.write', caller);
      return work(tx, await this.models.lockAll(tx));
    });
  }

  /** The list as it is now, inside a 409 when the change was refused. */
  private async answer(conflict: ConflictCode | null): Promise<AdminAiModelsResponse> {
    const list = await this.list();
    if (conflict) throw conflictWith(conflict, list);
    return list;
  }

  private async recordFirst(caller: AdminCaller, entry: AuditEntry): Promise<string> {
    const { id } = await this.actions.transaction(async (tx) => {
      await checkLockedCaller(this.actions, tx, 'platform.settings.write', caller);
      return this.audit.record(tx, entry);
    });
    return id;
  }

  /** Never throws: the caller is told of the failure itself. */
  private async recordFailure(entry: AuditEntry): Promise<void> {
    try {
      await this.actions.transaction((tx) => this.audit.record(tx, entry));
    } catch (error) {
      this.logger.error(`${entry.action} was not recorded: ${messageOf(error)}`);
    }
  }
}

/** Those switched on first, in the order of `AiModelChainRepository`; the others by name. */
function byChain(a: AiModel, b: AiModel): number {
  if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
  if (!a.enabled) return compare(a.modelId, b.modelId);
  return a.priority - b.priority || compare(a.id, b.id);
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isSameOrder = (rows: readonly AiModel[], ids: readonly string[]): boolean =>
  rows.length === ids.length && rows.every((row, i) => row.id === ids[i]);

/** What `AiModelChainRepository` asks of a model besides its switch. */
function blockedBy(model: AiModel): AdminAiModel['blockedBy'] {
  if (!model.isFree) return 'paid';
  return model.supportsStructuredOutputs ? null : 'no_structured_outputs';
}

function toView(model: AiModel, place: number | null, breaker: BreakerReading): AdminAiModel {
  const reason = AiModelDisabledReason.safeParse(model.disabledReason);
  return {
    id: model.id,
    modelId: model.modelId,
    displayName: model.displayName,
    contextLength: model.contextLength,
    maxCompletionTokens: model.maxCompletionTokens,
    isFree: model.isFree,
    supportsStructuredOutputs: model.supportsStructuredOutputs,
    enabled: model.enabled,
    place,
    blockedBy: blockedBy(model),
    disabledReason: reason.success ? reason.data : null,
    expirationDate: model.expirationDate?.toISOString() ?? null,
    missingFromCatalogSince: model.missingFromCatalogSince?.toISOString() ?? null,
    catalogSyncedAt: model.catalogSyncedAt.toISOString(),
    breaker,
  };
}

function conflictWith(code: ConflictCode, list: AdminAiModelsResponse): HttpException {
  return new ConflictException(
    AdminAiModelsConflictResponseSchema.parse({ ...errorBody(409, code), ...list }),
  );
}

function unknownModel(): HttpException {
  return new BadRequestException({
    ...{ statusCode: 400, code: 'validation.failed', message: errorMessage('validation.failed') },
    issues: [fieldConflictIssue('ids', 'resource.not_found')],
  } satisfies ValidationErrorResponse);
}

function entryOf(caller: AdminCaller, reason: string, action: string): AuditEntry {
  return {
    actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
    action,
    reason,
    request: caller.request,
  };
}

const targetOf = ({ id, provider, modelId }: AiModel) => ({
  target: { type: 'ai_model', id },
  meta: { provider, modelId },
});

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
