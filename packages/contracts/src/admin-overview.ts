import { z } from 'zod';
import { WorkspaceRoleSchema } from './workspace.js';

/**
 * The platform admin overview (UL-564): counters, the users list and one user's card. Nothing
 * here carries the text of a message, a task or any other content of a workspace (ADR-0007).
 */

const count = z.number().int().nonnegative();

/** `GET /api/admin/stats`. */
export const AdminStatsResponseSchema = z.object({
  workspaces: z.object({ total: count }),
  users: z.object({
    total: count.meta({ description: 'Every account, deactivated ones included.' }),
    active7d: count.meta({ description: 'Users whose own session was used in the last 7 days.' }),
    active30d: count.meta({ description: 'The same for the last 30 days.' }),
    deactivated: count,
    unverifiedEmail: count,
  }),
  messages: z.object({
    last24h: count.meta({
      description: 'Messages created in the last 24 hours and not deleted since.',
    }),
  }),
  files: z.object({
    readyBytes: z.string().regex(/^\d+$/).meta({
      description: 'Total size of uploaded files, bytes; a string because it can pass 2^53.',
    }),
  }),
  generatedAt: z.iso.datetime(),
});

export type AdminStatsResponse = z.infer<typeof AdminStatsResponseSchema>;

export const ADMIN_USERS_PAGE_LIMIT = 100;
export const ADMIN_USERS_DEFAULT_PAGE_SIZE = 50;
export const ADMIN_USERS_MAX_OFFSET = 10_000;
export const ADMIN_USERS_QUERY_MIN_LENGTH = 2;
export const ADMIN_USERS_QUERY_MAX_LENGTH = 100;

export const AdminUserSort = z.enum(['newest', 'name', 'lastActive']);

export type AdminUserSort = z.infer<typeof AdminUserSort>;

const booleanText = z.enum(['true', 'false']).transform((value) => value === 'true');

/** A whole number written in a query string, no longer than `max` is. */
export const integerText = (max: number) =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]*)$/, 'must be a whole number')
    .max(String(max).length)
    .transform(Number);

/** The search text of an admin list, trimmed. */
export const AdminSearchTextSchema = z
  .string()
  .trim()
  .min(ADMIN_USERS_QUERY_MIN_LENGTH)
  .max(ADMIN_USERS_QUERY_MAX_LENGTH)
  .refine((value) => !value.includes('\u0000'), {
    error: 'Search text must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/**
 * Query of `GET /api/admin/users`. Every field arrives as a string; unknown keys are dropped.
 *
 * - `q`: part of the name or the email, any case; `%` and `_` are ordinary characters.
 * - `status`, `emailVerified`, `twoFactor`: filters, combined with AND.
 * - `sort`: `newest` (registered last first), `name`, or `lastActive` (never active last).
 * - `offset` and `limit`: the page.
 *
 * Every answered page is journaled (`admin.user.list`): the ids shown, never the search text.
 */
export const AdminUsersQuerySchema = z.object({
  q: AdminSearchTextSchema.optional(),
  status: z.enum(['active', 'deactivated']).optional(),
  emailVerified: booleanText.optional(),
  twoFactor: booleanText.optional(),
  sort: AdminUserSort.default('newest'),
  offset: integerText(ADMIN_USERS_MAX_OFFSET)
    .pipe(z.number().max(ADMIN_USERS_MAX_OFFSET))
    .default(0),
  limit: integerText(ADMIN_USERS_PAGE_LIMIT)
    .pipe(z.number().min(1).max(ADMIN_USERS_PAGE_LIMIT))
    .default(ADMIN_USERS_DEFAULT_PAGE_SIZE),
});

/** The query as the client writes it (strings), before parsing. */
export type AdminUsersQueryInput = z.input<typeof AdminUsersQuerySchema>;
/** The parsed query, defaults applied. */
export type AdminUsersQuery = z.output<typeof AdminUsersQuerySchema>;

/** One row of the users list. */
export const AdminUserSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  deactivatedAt: z.iso.datetime().nullable(),
  twoFactorEnabled: z.boolean(),
  platformRole: z.enum(['PLATFORM_ADMIN']).nullable(),
  lastActiveAt: z.iso.datetime().nullable().meta({
    description: "When one of the user's own sessions was last used; null when there is none.",
  }),
  workspaceCount: count,
});

export type AdminUser = z.infer<typeof AdminUserSchema>;

export const AdminUsersResponseSchema = z.object({
  items: z.array(AdminUserSchema),
  total: count.meta({ description: 'How many users match the query, all pages together.' }),
});

export type AdminUsersResponse = z.infer<typeof AdminUsersResponseSchema>;

export const AdminUserParamsSchema = z.object({ userId: z.uuid() });

export type AdminUserParams = z.infer<typeof AdminUserParamsSchema>;

/**
 * `GET /api/admin/users/:userId`: the user's card. No password hash, token or secret, and no IP
 * address or user agent: the audit journal has those where they matter. Reading it is journaled
 * (`admin.user.view`).
 */
export const AdminUserDetailsResponseSchema = AdminUserSchema.extend({
  deactivationReason: z.string().nullable().meta({
    description: 'Why an admin closed the account (UL-565); null while it is active.',
  }),
  tz: z.string(),
  locale: z.string().nullable(),
  signIn: z.object({
    password: z.boolean(),
    passkeys: count,
    providers: z.array(z.object({ provider: z.string(), login: z.string() })),
    twoFactorEnabled: z.boolean(),
  }),
  workspaces: z.array(
    z.object({ id: z.uuid(), slug: z.string(), name: z.string(), role: WorkspaceRoleSchema }),
  ),
  sessions: z
    .array(
      z.object({
        id: z.uuid(),
        createdAt: z.iso.datetime(),
        lastUsedAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
        current: z.boolean().meta({ description: "The caller's own session." }),
      }),
    )
    .meta({ description: 'Live sessions of the user, most recently used first, at most 100.' }),
});

export type AdminUserDetailsResponse = z.infer<typeof AdminUserDetailsResponseSchema>;
