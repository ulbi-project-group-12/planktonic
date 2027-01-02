import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type ErrorCode,
  errorMessage,
  fieldConflictIssue,
  type UpdateWorkspaceAiSettingsRequest,
  type ValidationErrorResponse,
  type WorkspaceAiSettingsResponse,
  WorkspaceAiSettingsResponseSchema,
  type WorkspaceAiSettingsTestResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { type AuditEntry, AuditService } from '../../core/audit/audit.service.js';
import { aiKeyRingFromEnv, type Env, type TwoFactorKeyRing } from '../../core/config/env.js';
import { apiError } from '../../core/errors/api-error.js';
import {
  type AllowedHosts,
  outboundBaseUrl,
  parseAllowedHosts,
} from '../../core/http/outbound-address.js';
import { SettingsService } from '../../core/settings/settings.service.js';
import type { ReauthCaller } from '../auth/reauth/reauth.service.js';
import { AiGateWaiters } from './ai-gate-waiters.js';
import { AiRequestsRepository } from './ai-requests.repository.js';
import { AiProviderChecks } from './ai-provider-check.js';
import { aiOffered } from './ai-switch.js';
import { keyTail, openProviderKey, sealProviderKey } from './ai-key-secrets.js';
import {
  type AiSettingsWrite,
  type NewAiSettings,
  type StoredAiSettings,
  WorkspaceAiSettingsRepository,
} from './workspace-ai-settings.repository.js';

function invalidField(path: 'baseUrl' | 'apiKey', code: ErrorCode): BadRequestException {
  const response: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: errorMessage('validation.failed'),
    issues: [fieldConflictIssue(path, code)],
  };
  return new BadRequestException(response);
}

/** The values of a change the journal keeps: nothing of the key, not even its end. */
function journalled(settings: NewAiSettings) {
  const { baseUrl, chatModel, enabled, dailyTokenBudget, rpmLimit } = settings;
  return { baseUrl, chatModel, enabled, dailyTokenBudget, rpmLimit };
}

/**
 * The own AI provider of a workspace (UL-537): stored here, for its owner and admins only. The access
 * key is sealed as soon as it arrives; only the worker opens it, for a call (`AiOwnProviders`).
 */
@Injectable()
export class WorkspaceAiSettingsService {
  private readonly logger = new Logger(WorkspaceAiSettingsService.name);
  private readonly ring: TwoFactorKeyRing | null;
  private readonly allowedHosts: AllowedHosts;

  constructor(
    private readonly repository: WorkspaceAiSettingsRepository,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly requests: AiRequestsRepository,
    private readonly waiters: AiGateWaiters,
    private readonly checks: AiProviderChecks,
    config: ConfigService<Env, true>,
  ) {
    this.ring = aiKeyRingFromEnv({
      AI_KEYS_ENCRYPTION_KEYS: config.get('AI_KEYS_ENCRYPTION_KEYS', { infer: true }),
    });
    this.allowedHosts =
      parseAllowedHosts(config.get('AI_BYOK_ALLOWED_HOSTS', { infer: true })) ?? new Set();
  }

  async get(slug: string, userId: string): Promise<WorkspaceAiSettingsResponse> {
    const { workspaceId } = await this.writable(slug, userId);
    return this.answer(workspaceId, await this.repository.find(workspaceId));
  }

  async save(
    slug: string,
    caller: ReauthCaller,
    { apiKey, base, ...values }: UpdateWorkspaceAiSettingsRequest,
  ): Promise<WorkspaceAiSettingsResponse> {
    const write = await this.writable(slug, caller.userId);
    const { workspaceId } = write;
    const ring = this.availableRing();
    if (!ring) throw apiError(503, 'ai.own_provider_unavailable');
    const baseUrl = outboundBaseUrl(values.baseUrl, this.allowedHosts);
    if (baseUrl === null) throw invalidField('baseUrl', 'ai.provider_url_not_allowed');
    const given = apiKey === undefined ? null : this.seal(apiKey, { workspaceId, baseUrl }, ring);

    const saved = await this.repository.save(
      write,
      (stored) => {
        if ((stored?.version ?? null) !== base) throw apiError(409, 'request.conflict');
        const key = given ?? this.keptKey(stored, { ...values, baseUrl }, workspaceId);
        return { ...values, baseUrl, ...key };
      },
      (tx, before, after) =>
        this.audit.record(tx, {
          ...this.entry('workspace.ai_settings.update', workspaceId, caller),
          before: before && journalled(before),
          after: { ...journalled(after), keyChanged: given !== null },
        }),
    );
    await this.wakeWaiting(workspaceId);
    return this.answer(workspaceId, saved);
  }

  /** Works without the encryption key and with the switch off: a stored secret can always be removed. */
  async remove(slug: string, caller: ReauthCaller): Promise<void> {
    const write = await this.writable(slug, caller.userId);
    await this.repository.remove(write, (tx, before) =>
      this.audit.record(tx, {
        ...this.entry('workspace.ai_settings.remove', write.workspaceId, caller),
        before: journalled(before),
      }),
    );
    await this.wakeWaiting(write.workspaceId);
  }

  /**
   * Asks the stored provider one small question (UL-1125), also while it is switched off, and answers
   * whether it works. A save during the check ends it, and the new settings are checked in the time that is
   * left; somebody who asks after that save has almost the whole time.
   */
  async test(slug: string, caller: ReauthCaller): Promise<WorkspaceAiSettingsTestResponse> {
    const write = await this.writable(slug, caller.userId);
    const { workspaceId } = write;
    this.assertCheckable();
    await this.repository.beforeCheck(write, (tx) =>
      this.audit.record(tx, this.entry('workspace.ai_settings.test', workspaceId, caller)),
    );
    const error = await this.checks.run(workspaceId, async () => {
      this.assertCheckable();
      const stored = await this.repository.find(workspaceId);
      if (!stored) throw apiError(409, 'request.conflict');
      return stored.version;
    });
    // The role may be gone by now, and the outcome with it.
    await this.writable(slug, caller.userId);
    return { error };
  }

  private assertCheckable(): void {
    if (!this.availableRing()) throw apiError(503, 'ai.own_provider_unavailable');
    if (!aiOffered(this.settings)) throw apiError(503, 'ai.disabled');
  }

  /** The requests and summaries that wait go to the provider stored now. Never throws: the change is committed. */
  private async wakeWaiting(workspaceId: string): Promise<void> {
    try {
      await this.waiters.wakeWorkspace({
        requests: await this.requests.listQueuedIdsOf(workspaceId),
        summaries: await this.requests.listPendingSummariesOf(workspaceId),
      });
    } catch (error) {
      const why = error instanceof Error ? error.name : 'unknown';
      this.logger.warn(`What waits for the AI provider of ${workspaceId} was not read (${why})`);
    }
  }

  /** The refusals of a rename (`WorkspaceService.update`): hidden from others, forbidden to members. */
  private async writable(slug: string, userId: string): Promise<AiSettingsWrite> {
    const workspace = await this.repository.findWorkspace(slug);
    const user = { id: userId };
    const can = (permission: 'workspace.read' | 'workspace.update') =>
      workspace !== null && this.access.can(user, permission, { workspaceId: workspace.id });
    if (!workspace || !(await can('workspace.read'))) throw apiError(404, 'workspace.not_found');
    if (!(await can('workspace.update'))) {
      // Removed since the check above: the workspace is hidden from them now.
      if (!(await can('workspace.read'))) throw apiError(404, 'workspace.not_found');
      throw apiError(403, 'workspace.update_forbidden');
    }
    return {
      workspaceId: workspace.id,
      userId,
      canUpdate: (role) => this.access.canUpdateWorkspace(role),
    };
  }

  /** The encryption keys, null while the server takes no provider of a workspace. */
  private availableRing(): TwoFactorKeyRing | null {
    return this.settings.get('ai.byok_enabled') ? this.ring : null;
  }

  private seal(
    apiKey: string,
    owner: { workspaceId: string; baseUrl: string },
    ring: TwoFactorKeyRing,
  ): Pick<NewAiSettings, 'apiKeyCiphertext' | 'apiKeyLast4'> {
    return { apiKeyCiphertext: sealProviderKey(apiKey, owner, ring), apiKeyLast4: keyTail(apiKey) };
  }

  /**
   * The stored key for a save without one. It was given for one address, so it never goes along to
   * another; and settings are not switched on with a key nobody can read.
   */
  private keptKey(
    stored: StoredAiSettings | null,
    next: { baseUrl: string; enabled: boolean },
    workspaceId: string,
  ): Pick<NewAiSettings, 'apiKeyCiphertext' | 'apiKeyLast4'> {
    if (!stored) throw invalidField('apiKey', 'validation.required');
    if (stored.baseUrl !== next.baseUrl || (next.enabled && !this.isUsable(workspaceId, stored))) {
      throw invalidField('apiKey', 'ai.provider_key_required');
    }
    return { apiKeyCiphertext: stored.apiKeyCiphertext, apiKeyLast4: stored.apiKeyLast4 };
  }

  private isUsable(workspaceId: string, { apiKeyCiphertext, baseUrl }: StoredAiSettings): boolean {
    return openProviderKey(apiKeyCiphertext, { workspaceId, baseUrl }, this.ring) !== null;
  }

  private entry(action: string, workspaceId: string, caller: ReauthCaller): AuditEntry {
    return {
      actor: { kind: 'user', userId: caller.userId, sessionId: caller.sessionId },
      action,
      target: { type: 'workspace', id: workspaceId },
      // `dailyTokenBudget` is a number, not a token. A text that looks like a key is still masked.
      maskFieldNames: false,
      request: caller.request,
    };
  }

  private answer(
    workspaceId: string,
    stored: StoredAiSettings | null,
  ): WorkspaceAiSettingsResponse {
    // The schema drops what it does not name: the sealed key.
    return WorkspaceAiSettingsResponseSchema.parse({
      available: this.availableRing() !== null,
      own: stored && {
        ...stored,
        lastCheckedAt: stored.lastCheckedAt?.toISOString() ?? null,
        apiKeyUsable: this.isUsable(workspaceId, stored),
      },
    });
  }
}
