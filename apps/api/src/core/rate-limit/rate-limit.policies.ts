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
 * - `message.change`: deleting a message or a reply, adding or taking back a reaction, pinning and
 *   unpinning, all together (UL-920); each is announced to readers of the channel. 20 per 5 s is
 *   twice what a fast clicker does, 120 per minute is two a second for a moderator cleaning a thread.
 *   A request that changes nothing (a reaction already there) counts too.
 * - `conversation.open`: 30 per minute and 300 per hour. It opens the DM that is there or creates it,
 *   and the web asks on every opening from a profile, so it does not share the strict `create`.
 * - `invite`: workspace invitations, private channel invitations and project members, together. 60
 *   per minute fills a new channel with a team of 50, one call each; 300 per hour.
 * - `create`: group conversations, channels, projects and attempts to create a workspace, together.
 *   20 per 10 minutes covers setting up a workspace in one sitting; 60 per day. A retried group
 *   create that is stored is not counted.
 * - `workspace.create`: 3 per hour and 10 per day; a person does it a few times ever. Counted in
 *   WorkspaceService once the slug is free, so a taken or invalid one spends nothing of it.
 * - `schedule`: 30 per minute, new scheduled messages and changes of them (planning a week is 5 to 10
 *   messages). A retried create that is stored is not counted.
 * - `push.test`: 5 per minute and 20 per hour; each sends to every subscribed browser of the caller.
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
  'message.change': [
    { limit: 20, windowMs: 5_000 },
    { limit: 120, windowMs: 60_000 },
  ],
  'conversation.open': [
    { limit: 30, windowMs: 60_000 },
    { limit: 300, windowMs: 3_600_000 },
  ],
  invite: [
    { limit: 60, windowMs: 60_000 },
    { limit: 300, windowMs: 3_600_000 },
  ],
  create: [
    { limit: 20, windowMs: 10 * 60_000 },
    { limit: 60, windowMs: 24 * 3_600_000 },
  ],
  'workspace.create': [
    { limit: 3, windowMs: 3_600_000 },
    { limit: 10, windowMs: 24 * 3_600_000 },
  ],
  schedule: [{ limit: 30, windowMs: 60_000 }],
  'push.test': [
    { limit: 5, windowMs: 60_000 },
    { limit: 20, windowMs: 3_600_000 },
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
