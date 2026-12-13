// Variables only the worker reads (UL-382). The api validates `envSchema` alone, which strips
// these keys, so the api starts without them and never holds an LLM key: only the worker calls
// the model (phase 13, "only the worker calls the model").
import { z } from 'zod';
import { emptyAsUnset, validateEnv, type Env } from './env.js';

const AI_VARIABLES = ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'AI_CHAT_MODEL'] as const;

const aiEnvSchema = z
  .object({
    // Any OpenAI-compatible endpoint (OpenAI, OpenRouter, Ollama, vLLM...): the provider changes
    // here and nowhere in code. Passed to the SDK explicitly, so its own env lookup never runs.
    OPENAI_BASE_URL: z.preprocess(
      emptyAsUnset,
      z
        .url({ protocol: /^https?$/ })
        .refine((value) => !value.includes('?') && !value.includes('#'), {
          message: 'must be an http(s) URL without a query or fragment',
        })
        .optional(),
    ),
    // A server that needs no key (a local Ollama) still takes any non-empty value.
    OPENAI_API_KEY: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
    // The default chat model only: a call may name another one (the admin's model chain, UL-548).
    AI_CHAT_MODEL: z.preprocess(emptyAsUnset, z.string().trim().min(1).max(200).optional()),
  })
  // Half a provider would fail on the first job instead of at startup: name what is missing.
  .superRefine((env, context) => {
    const missing = AI_VARIABLES.filter((name) => env[name] === undefined);
    if (missing.length === 0 || missing.length === AI_VARIABLES.length) return;
    for (const name of missing) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: `is required together with the other AI variables (${AI_VARIABLES.join(', ')})`,
      });
    }
  });

export type AiEnv = z.output<typeof aiEnvSchema>;
export type WorkerEnv = Env & AiEnv;

/** The worker's ConfigModule `validate` hook: the shared env plus the worker-only variables. */
export function validateWorkerEnv(raw: Record<string, unknown>): WorkerEnv {
  const env = validateEnv(raw);
  const result = aiEnvSchema.safeParse(raw);
  if (result.success) return { ...env, ...result.data };
  // The path and the rule only, never the received value (a misplaced key must not be logged).
  const problems = result.error.issues.map(
    (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
  );
  throw new Error(`Invalid environment: ${problems.join('; ')}`);
}
