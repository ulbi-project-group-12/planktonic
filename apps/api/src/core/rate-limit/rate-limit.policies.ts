/** One window of a policy: at most `limit` hits per `windowMs`. */
export interface RateLimitWindow {
  limit: number;
  windowMs: number;
}

/**
 * Every per-user limit in one place (UL-417, STACK §4.7). A policy is a set of windows that all
 * have to pass, counted together in Redis (RateLimitStore), so the two api replicas share them.
 * The AI request limit is a system setting (`rate_limits.ai_request`), counted by the same limiter.
 *
 * - `message.send`: 5 per 5 s against bursts and 60 per minute against a steady flood.
 * - `message.edit`: 30 per minute and 300 per hour, channel messages and thread replies together.
 *   Every edit can have the AI search index built again for up to two windows (UL-388).
 * - `typing`: 1 per 2 s; the socket drops the rest silently.
 * - `upload`: upload links, one per file (UL-418). 60 per minute lets a user drop a folder of
 *   photos or fill several messages of 10 files in a row; 300 per hour caps how much one user can
 *   put into storage.
 * - `search`: pages of the message search (UL-907), each a ranked query. 10 per 5 s, because the web
 *   reads every loaded page of a result again at once when it refreshes; 30 per minute against a
 *   script.
 * - `github.connect`: 30 per 15 min, starts and completions together; one completion makes up to
 *   27 requests to GitHub.
 * - `github.pr_link`: 10 per minute; a pull request without a record makes 3 requests to GitHub,
 *   which count towards the limit of the whole installation.
 * - `ai.provider_check`: 5 per minute and 30 per hour; each may ask the own AI provider of a workspace
 *   and holds the request for up to 15 s (UL-1125).
 */
export const RATE_LIMIT_POLICIES = {
  'message.send': [
    { limit: 5, windowMs: 5_000 },
    { limit: 60, windowMs: 60_000 },
  ],
  'message.edit': [
    { limit: 30, windowMs: 60_000 },
    { limit: 300, windowMs: 3_600_000 },
  ],
  typing: [{ limit: 1, windowMs: 2_000 }],
  upload: [
    { limit: 60, windowMs: 60_000 },
    { limit: 300, windowMs: 3_600_000 },
  ],
  search: [
    { limit: 10, windowMs: 5_000 },
    { limit: 30, windowMs: 60_000 },
  ],
  'github.connect': [{ limit: 30, windowMs: 15 * 60_000 }],
  'github.pr_link': [{ limit: 10, windowMs: 60_000 }],
  'ai.provider_check': [
    { limit: 5, windowMs: 60_000 },
    { limit: 30, windowMs: 3_600_000 },
  ],
} as const satisfies Record<string, readonly RateLimitWindow[]>;

export type RateLimitPolicy = keyof typeof RATE_LIMIT_POLICIES;

export type RateLimitPolicies = Readonly<Record<RateLimitPolicy, readonly RateLimitWindow[]>>;

/** DI token of the policies, so a test that floods on purpose can raise them. */
export const RATE_LIMIT_POLICIES_TOKEN = Symbol('RATE_LIMIT_POLICIES');
