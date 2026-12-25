// Variables only the worker reads (UL-382, UL-387). The api validates `envSchema` alone, which
// strips these keys, so the api starts without them and never holds an LLM key: only the worker
// calls the model (phase 13, "only the worker calls the model").
import { z } from 'zod';
import { emptyAsUnset, validateEnv, type Env } from './env.js';

const AI_VARIABLES = ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'AI_CHAT_MODEL'] as const;

const providerUrl = () =>
  z.preprocess(
    emptyAsUnset,
    z
      .url({ protocol: /^https?$/ })
      .refine((value) => !value.includes('?') && !value.includes('#'), {
        message: 'must be an http(s) URL without a query or fragment',
      })
      .optional(),
  );

const aiEnvSchema = z
  .object({
    // Any OpenAI-compatible endpoint (OpenAI, OpenRouter, Ollama, vLLM...): the provider changes
    // here and nowhere in code. Passed to the SDK explicitly, so its own env lookup never runs.
    OPENAI_BASE_URL: providerUrl(),
    // A server that needs no key (a local Ollama) still takes any non-empty value.
    OPENAI_API_KEY: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
    // The default chat model only: a call may name another one (the admin's model chain, UL-548).
    AI_CHAT_MODEL: z.preprocess(emptyAsUnset, z.string().trim().min(1).max(200).optional()),
  })
  .superRefine((env, context) => {
    requireAllOrNone(env, AI_VARIABLES, 'AI', context);
  });

const EMBED_VARIABLES = ['EMBED_BASE_URL', 'EMBED_API_KEY', 'AI_EMBED_MODEL', 'EMBED_DIM'] as const;

/** The size of `ai_chunks.embedding`, vector(1024) since the migration 20261223022001_ai_chunks. */
export const AI_CHUNK_DIM = 1024;

/**
 * Tokens of the day limit that each text of a batch needs, so that a full batch always fits an
 * unused day: up to 2000 estimated tokens for the longest text, and background work may use 0.8 of
 * the day (ai-embedder.spec.ts checks this number against both).
 */
export const EMBED_DAY_TOKENS_PER_BATCH_TEXT = 2_500;

const embedEnvSchema = z
  .object({
    // Any OpenAI-compatible endpoint with /embeddings; it need not be the chat provider.
    EMBED_BASE_URL: providerUrl(),
    EMBED_API_KEY: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
    AI_EMBED_MODEL: z.preprocess(emptyAsUnset, z.string().trim().min(1).max(200).optional()),
    EMBED_DIM: z.preprocess(
      emptyAsUnset,
      z.coerce
        .number()
        .refine((value) => value === AI_CHUNK_DIM, {
          message: `must be ${String(AI_CHUNK_DIM)}: the column is vector(${String(AI_CHUNK_DIM)}), another dimension needs a migration and a full re-index`,
        })
        .optional(),
    ),
    // Texts in one request; some providers take no more than 10.
    AI_EMBED_BATCH_SIZE: z.preprocess(
      emptyAsUnset,
      z.coerce.number().int().min(1).max(100).default(10),
    ),
    // The provider's limits for this deployment: tokens per UTC day and requests per minute.
    AI_SHARED_EMBED_TPD: z.preprocess(
      emptyAsUnset,
      z.coerce.number().int().min(100_000).default(9_000_000),
    ),
    AI_SHARED_EMBED_RPM: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1).default(300)),
  })
  .superRefine((env, context) => {
    requireAllOrNone(env, EMBED_VARIABLES, 'embedding', context);
    // A batch above the background share of a whole day would wait for ever.
    if (env.AI_SHARED_EMBED_TPD < env.AI_EMBED_BATCH_SIZE * EMBED_DAY_TOKENS_PER_BATCH_TEXT) {
      context.addIssue({
        code: 'custom',
        path: ['AI_SHARED_EMBED_TPD'],
        message: `must be at least ${String(EMBED_DAY_TOKENS_PER_BATCH_TEXT)} times AI_EMBED_BATCH_SIZE`,
      });
    }
  });

/** Half a provider would fail on the first job instead of at startup: name what is missing. */
function requireAllOrNone<Name extends string>(
  env: Partial<Record<Name, unknown>>,
  names: readonly Name[],
  what: string,
  context: z.RefinementCtx,
): void {
  const missing = names.filter((name) => env[name] === undefined);
  if (missing.length === 0 || missing.length === names.length) return;
  for (const name of missing) {
    context.addIssue({
      code: 'custom',
      path: [name],
      message: `is required together with the other ${what} variables (${names.join(', ')})`,
    });
  }
}

export type AiEnv = z.output<typeof aiEnvSchema>;
export type EmbedEnv = z.output<typeof embedEnvSchema>;
export type WorkerEnv = Env & AiEnv & EmbedEnv;

/** The worker's ConfigModule `validate` hook: the shared env plus the worker-only variables. */
export function validateWorkerEnv(raw: Record<string, unknown>): WorkerEnv {
  const env = validateEnv(raw);
  const ai = aiEnvSchema.safeParse(raw);
  const embed = embedEnvSchema.safeParse(raw);
  if (ai.success && embed.success) return { ...env, ...ai.data, ...embed.data };
  // The path and the rule only, never the received value (a misplaced key must not be logged).
  const problems = [...(ai.error?.issues ?? []), ...(embed.error?.issues ?? [])].map(
    (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
  );
  throw new Error(`Invalid environment: ${problems.join('; ')}`);
}
