import { z } from 'zod';
import type { ErrorCode } from './errors.js';

/**
 * A workspace's own AI provider (UL-537): an OpenAI-compatible address, a chat model and an access
 * key. The key goes one way: no response holds it, only its last characters.
 */

export const AI_PROVIDER_URL_MAX_LENGTH = 2_000;
export const AI_PROVIDER_MODEL_MAX_LENGTH = 200;
export const AI_PROVIDER_KEY_MAX_LENGTH = 4_000;
export const AI_PROVIDER_DAILY_TOKENS_MAX = 1_000_000_000;
export const AI_PROVIDER_RPM_MAX = 100_000;

/** Whether the address is allowed is a rule of the api: it depends on the server's settings. */
export const AiProviderUrlSchema = z.string().trim().min(1).max(AI_PROVIDER_URL_MAX_LENGTH);

export const AiProviderModelSchema = z
  .string()
  .trim()
  .min(1)
  .max(AI_PROVIDER_MODEL_MAX_LENGTH)
  .regex(/^\P{Cc}+$/u, { error: 'Expected a model name without control characters' });

/** Sent to the provider in a header, so printable ASCII without spaces. */
export const AiProviderKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(AI_PROVIDER_KEY_MAX_LENGTH)
  .regex(/^[\x21-\x7e]+$/, { error: 'Expected an access key without spaces' });

const dailyTokenBudget = z.int().min(1).max(AI_PROVIDER_DAILY_TOKENS_MAX).nullable();
const rpmLimit = z.int().min(1).max(AI_PROVIDER_RPM_MAX).nullable();

/**
 * Body of `PUT /workspaces/:slug/ai-settings`: the whole form.
 *
 * - `apiKey` is absent to keep the stored key. That works only for the address the key was given
 *   for: the first save and a changed `baseUrl` need the key.
 * - `null` in `dailyTokenBudget` and `rpmLimit` means no limit of their own.
 * - `base` is the `version` the form was loaded with, `null` when nothing was stored. If another one
 *   is stored by now, the answer is `409 request.conflict`.
 */
export const UpdateWorkspaceAiSettingsRequestSchema = z.strictObject({
  baseUrl: AiProviderUrlSchema,
  chatModel: AiProviderModelSchema,
  apiKey: AiProviderKeySchema.optional(),
  enabled: z.boolean(),
  dailyTokenBudget,
  rpmLimit,
  base: z.uuid().nullable(),
});

export type UpdateWorkspaceAiSettingsRequest = z.infer<
  typeof UpdateWorkspaceAiSettingsRequestSchema
>;

/** What a check of the connection (`POST /workspaces/:slug/ai-settings/test`) may find wrong. */
export const AI_PROVIDER_CHECK_ERROR_CODES = [
  'ai.provider_unauthorized',
  'ai.provider_unreachable',
  'ai.provider_model_not_found',
  'ai.provider_timeout',
  'ai.provider_refused',
] as const satisfies readonly ErrorCode[];

export type AiProviderCheckErrorCode = (typeof AI_PROVIDER_CHECK_ERROR_CODES)[number];

const checkError = z.enum(AI_PROVIDER_CHECK_ERROR_CODES).nullable();

export const WorkspaceAiProviderSchema = z.object({
  /** As the server stores it: normalized, without a slash at the end. */
  baseUrl: z.string(),
  chatModel: z.string(),
  /** `null` for a key too short to show a part of it. */
  apiKeyLast4: z.string().nullable(),
  /**
   * `false`: the server can no longer read the stored key (its own encryption key was replaced or
   * removed), so the access key has to be entered again.
   */
  apiKeyUsable: z.boolean(),
  enabled: z.boolean(),
  dailyTokenBudget,
  rpmLimit,
  version: z.uuid(),
  /**
   * When the provider was last asked with these settings, by a check or by an AI request that it
   * answered or whose key it rejected; `null` after a save. `lastCheckError` is what came of it, `null`
   * when it went well.
   */
  lastCheckedAt: z.iso.datetime().nullable(),
  lastCheckError: checkError,
});

export type WorkspaceAiProvider = z.infer<typeof WorkspaceAiProviderSchema>;

/**
 * `available`: whether this server takes a provider of a workspace at all. While it is `false` a
 * save answers `503 ai.own_provider_unavailable`; what is stored can still be read and removed.
 */
export const WorkspaceAiSettingsResponseSchema = z.object({
  available: z.boolean(),
  own: WorkspaceAiProviderSchema.nullable(),
});

export type WorkspaceAiSettingsResponse = z.infer<typeof WorkspaceAiSettingsResponseSchema>;

/** Answer of `POST /workspaces/:slug/ai-settings/test`: `error` is `null` when the provider works. */
export const WorkspaceAiSettingsTestResponseSchema = z.object({ error: checkError });

export type WorkspaceAiSettingsTestResponse = z.infer<typeof WorkspaceAiSettingsTestResponseSchema>;
