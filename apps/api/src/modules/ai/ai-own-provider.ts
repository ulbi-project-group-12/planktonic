import type { BlockList } from 'node:net';
import { Logger } from '@nestjs/common';
import { APIConnectionTimeoutError, APIError } from 'openai';
import type { AiRequestErrorCode } from '@app/contracts';
import { aiKeyRingFromEnv, type Env, type TwoFactorKeyRing } from '../../core/config/env.js';
import {
  type AllowedHosts,
  outboundBaseUrl,
  parseAllowedHosts,
  parseClosedAddresses,
} from '../../core/http/outbound-address.js';
import { outboundFetch, type OutboundFetchOptions } from '../../core/http/outbound-fetch.js';
import type { SettingsService } from '../../core/settings/settings.service.js';
import { chatGateOf } from './ai-chat-gate.js';
import { AiOwnProviderError, AiProviderChangedError, AiUnsentTimeoutError } from './ai-errors.js';
import {
  AiModelRefusedError,
  AiTokensSpentError,
  classifyAiFailure,
  rootOf,
} from './ai-failure.js';
import { openProviderKey } from './ai-key-secrets.js';
import { type AiChatRequest, type AiChatResult, AiProvider } from './ai-provider.js';
import { AiDisabledError, aiSwitchNow, AiSwitchUnknownError } from './ai-switch.js';
import type { ProviderGate } from './provider-gate.js';
import type {
  StoredAiSettings,
  WorkspaceAiSettingsRepository,
} from './workspace-ai-settings.repository.js';

export type OwnProviderEnv = Partial<
  Pick<Env, 'AI_KEYS_ENCRYPTION_KEYS' | 'AI_BYOK_ALLOWED_HOSTS' | 'AI_BYOK_CLOSED_ADDRESSES'>
>;

/** The provider a workspace chose, for one call. */
export interface OwnProvider {
  version: string;
  dailyTokenBudget: number | null;
  chat<T>(request: AiChatRequest<T>): Promise<AiChatResult<T>>;
}

/** How long the outcome of a call may wait until what the owner sees of it is stored. */
const NOTE_WAIT_MS = 1_000;

/** Statuses about our request or the account that no retry cures; 401, 403 and 404 say more. */
const REFUSED: ReadonlySet<number | undefined> = new Set([400, 402, 413, 422]);

/**
 * The own AI providers of workspaces, in the worker (UL-950). `AiModelChain` asks for each call whose
 * provider answers it, and again right before the text leaves. The rule: what is stored at that last
 * look decides. A text that has left cannot be taken back.
 *
 * A workspace whose provider is switched on is never answered by the shared one. When its provider
 * cannot be used, the request fails.
 *
 * The access key is opened for one call and lives no longer than it: no client is kept, as it would
 * save nothing, each call having its own connection.
 */
export class AiOwnProviders {
  private readonly logger = new Logger(AiOwnProviders.name);
  private readonly ring: TwoFactorKeyRing | null;
  private readonly allowed: AllowedHosts;
  private readonly closed: BlockList;

  constructor(
    private readonly repository: WorkspaceAiSettingsRepository,
    private readonly gate: ProviderGate,
    private readonly settings: SettingsService,
    env: OwnProviderEnv,
    /** Tests only: a name server and a certificate authority of their own. */
    private readonly connection: Pick<OutboundFetchOptions, 'lookup' | 'ca'> = {},
  ) {
    this.ring = aiKeyRingFromEnv(env);
    const allowed = parseAllowedHosts(env.AI_BYOK_ALLOWED_HOSTS);
    const closed = parseClosedAddresses(env.AI_BYOK_CLOSED_ADDRESSES);
    // The environment was checked at the start.
    if (!allowed || !closed) throw new Error('AI_BYOK_*: not checked');
    this.allowed = allowed;
    this.closed = closed;
  }

  /** The provider of the workspace, or null when it uses the shared one. Throws when it cannot be used. */
  async find(workspaceId: string): Promise<OwnProvider | null> {
    const stored = await this.repository.find(workspaceId);
    if (!stored?.enabled) return null;
    const { version } = stored;
    if (!this.settings.get('ai.byok_enabled')) throw new AiOwnProviderError('ai.disabled');
    const baseURL = outboundBaseUrl(stored.baseUrl, this.allowed);
    // The list of allowed hosts may have changed since the save.
    if (baseURL === null) throw new AiOwnProviderError('ai.provider_unreachable');
    const owner = { workspaceId, baseUrl: stored.baseUrl };
    const apiKey = openProviderKey(stored.apiKeyCiphertext, owner, this.ring);
    if (apiKey === null) {
      await this.note(workspaceId, version, new Date(), 'ai.provider_unauthorized');
      throw new AiOwnProviderError('ai.provider_unauthorized');
    }
    const { allowed, closed, connection } = this;
    const { key, limits } = chatGateOf(workspaceId, stored);
    const provider = new AiProvider(
      {
        baseURL,
        // The real one is known to `fetch` alone.
        apiKey: 'sealed',
        defaultModel: stored.chatModel,
        limits,
        fetch: outboundFetch({ ...connection, apiKey, allowed, closed }),
      },
      this.gate,
      key,
    );
    return {
      version,
      dailyTokenBudget: stored.dailyTokenBudget,
      chat: (request) => this.ask(workspaceId, stored, provider, request),
    };
  }

  /**
   * The last look before a text leaves: throws unless the workspace still has the provider that was
   * found, by its `version`, or still none (null). The switches are asked after the query, from memory.
   */
  async confirm(workspaceId: string, version: string | null): Promise<void> {
    const stored = await this.repository.find(workspaceId);
    if ((stored?.enabled ? stored.version : null) !== version) throw new AiProviderChangedError();
    const now = aiSwitchNow(this.settings);
    if (now !== 'on') throw now === 'off' ? new AiDisabledError() : new AiSwitchUnknownError();
    if (version !== null && !this.settings.get('ai.byok_enabled')) {
      throw new AiOwnProviderError('ai.disabled');
    }
  }

  private async ask<T>(
    workspaceId: string,
    { version }: StoredAiSettings,
    provider: AiProvider,
    request: AiChatRequest<T>,
  ): Promise<AiChatResult<T>> {
    const at = new Date();
    try {
      const answer = await provider.chat(request);
      // Always: a refusal may have been stored since the settings were read.
      await this.note(workspaceId, version, at, null);
      return answer;
    } catch (caught) {
      const cause = rootOf(caught);
      if (cause instanceof APIConnectionTimeoutError && !(cause instanceof AiUnsentTimeoutError)) {
        // It held a slot of the worker all that time: the next call waits, longer each time.
        await this.gate.hung(provider.gateKey);
      }
      const code = refusalOf(caught);
      if (code === 'ai.provider_unauthorized') await this.note(workspaceId, version, at, code);
      // Not the provider's own error: its text may repeat the key or the prompt.
      const error = code === null ? withoutText(cause) : new AiOwnProviderError(code);
      if (error === cause) throw caught;
      if (!(caught instanceof AiTokensSpentError)) throw error;
      const { model, tokensIn, tokensOut, final, unmetered } = caught;
      throw new AiTokensSpentError(model, tokensIn, tokensOut, { cause: error, final, unmetered });
    }
  }

  /**
   * For the owner, who sees it in the settings. Never throws and takes {@link NOTE_WAIT_MS} at most: the
   * outcome of the call counts. Stored for these settings only, and never over a call asked later.
   */
  private async note(
    workspaceId: string,
    version: string,
    at: Date,
    code: AiRequestErrorCode | null,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(resolve, NOTE_WAIT_MS, false);
    });
    const stored = this.repository.noteCheck(workspaceId, version, at, code).then(
      () => true,
      () => false,
    );
    const inTime = await Promise.race([stored, late]);
    clearTimeout(timer);
    if (!inTime) {
      this.logger.warn(`The AI provider state of workspace ${workspaceId} was not stored in time`);
    }
  }
}

/** The same failure for a retry and the author, by its status alone; any other error as it is. */
function withoutText(error: unknown): unknown {
  if (!(error instanceof APIError)) return error;
  const status = error.status as number | undefined;
  // Without one it is a lost connection or a time limit: no text of the provider.
  return status === undefined
    ? error
    : APIError.generate(status, undefined, undefined, new Headers());
}

/** The code of a refusal no retry cures and the owner can do something about; null for the rest. */
function refusalOf(error: unknown): AiRequestErrorCode | null {
  const cause = rootOf(error);
  if (cause instanceof AiModelRefusedError) {
    return cause.why === 'moderated' ? 'ai.provider_refused' : null;
  }
  if (!(cause instanceof APIError)) return null;
  const status = cause.status as number | undefined;
  if (cause.code === 'insufficient_quota' || REFUSED.has(status)) return 'ai.provider_refused';
  const { code } = classifyAiFailure(cause);
  return code === 'ai.provider_unauthorized' ? code : null;
}
