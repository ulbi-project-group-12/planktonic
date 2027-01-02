import { PASSWORD_MIN_LENGTH, PASSWORD_RESET_TTL_MINUTES } from '@app/contracts';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import { productNameFromFile } from '../mail/product-name.js';

/**
 * The system settings registry (UL-545, ADR-0007 §5; categories A–O of the platform admin
 * research, section 5). Every setting of the product is a key here: its zod schema, its default,
 * its category, how it is stored, whether it is a secret, whether a change needs a reason, and
 * which processes read it. The registry is code: a new setting is one entry, and nothing that is
 * not in it can be stored.
 *
 * Storage (ADR-0007 §5):
 * - `ENV`: only the environment. Read-only in the admin, secrets masked; `PUT` answers 409. This
 *   is where secrets, infrastructure addresses and ceilings live, and everything that would weaken
 *   the defence against a hijacked admin account (audit retention, Admin Mode, impersonation, the
 *   admin IP allowlist).
 * - `DB`: `system_settings` through the admin, with audit. An env value, if one is set, still
 *   wins and locks the field (409 `settings.locked_by_env`): env stays the emergency switch.
 * - `DB+ENV`: as `DB`; its env variable is the same lock, under the variable's existing name.
 *
 * Every `DB` / `DB+ENV` key can be locked by env: by its `env` name when it has one, otherwise by
 * `SETTING_<KEY>` (dots become `__`, e.g. `SETTING_ACCESS__REGISTRATION_MODE`). An env value is
 * JSON for non-string schemas (`true`, `20`, `["a.com"]`) and the raw text for string ones.
 *
 * Limits: a setting that restricts can be tightened from the admin but never loosened below the
 * hard bound in code (the password floor), and never above a ceiling the infrastructure sets in
 * env (`ceiling`).
 *
 * Actions (ACT) and CLI-only operations of the research table are not settings: they come with
 * their own tickets (UL-543, UL-550, UL-559, UL-564–568).
 */

export const SETTING_CATEGORIES = {
  A: 'Registration',
  B: 'Mail',
  C: 'Files',
  D: 'AI',
  E: 'Integrations',
  F: 'Push and notifications',
  G: 'Rate limits',
  H: 'Maintenance',
  I: 'Users',
  J: 'Workspaces',
  K: 'Data',
  L: 'Journal',
  M: 'Feature flags',
  N: 'Security',
  O: 'Observability',
} as const;

export type SettingCategory = keyof typeof SETTING_CATEGORIES;
export type SettingStorage = 'ENV' | 'DB' | 'DB+ENV';
export type SettingReader = 'api' | 'worker';

interface BaseDefinition {
  category: SettingCategory;
  /** One line for the admin: what the setting changes. */
  description: string;
  readers: readonly SettingReader[];
  /**
   * Nothing in the product reads this setting yet (UL-919): it is stored but changes nothing.
   * The admin shows the mark, the writer rejects saving it (409 settings.not_applied), and
   * settings.readers.spec.ts fails when a key has neither a reader nor the mark, so the mark
   * leaves the registry together with the first reader.
   */
  notApplied?: true;
}

/** A setting kept in `system_settings` (with an env lock). */
export interface DbDefinition<T = unknown> extends BaseDefinition {
  storage: 'DB' | 'DB+ENV';
  schema: z.ZodType<T>;
  /** The value when neither env nor the database has one. */
  default: (env: Env) => T;
  /** The env variable that locks the key; default `SETTING_<KEY>`. */
  env?: string;
  /** A change needs a `reason` (destructive global switches, retention). */
  requiresReason?: boolean;
  /** An extra check against env (an infrastructure ceiling, an env that forbids enabling). */
  // Method syntax on purpose: a definition of a concrete T must still fit DbDefinition<unknown>.
  check?(value: T, env: Env): string | null;
}

/** A setting only the environment sets: shown read-only, secrets masked. */
export interface EnvDefinition extends BaseDefinition {
  storage: 'ENV';
  env: keyof Env;
  /** A deprecated spelling still accepted on its own; read when `env` is unset. */
  legacyEnv?: keyof Env;
  secret?: boolean;
}

export type SettingDefinition = DbDefinition | EnvDefinition;

const rateWindow = z
  .object({
    limit: z.number().int().min(1).max(100_000),
    windowMs: z
      .number()
      .int()
      .min(1_000)
      .max(7 * 24 * 60 * 60 * 1000),
  })
  .strict();
const rateWindows = z.array(rateWindow).min(1).max(5);
// The limiter keys a window's counter by its length, so two windows of one length would share a
// counter and count every hit twice. Only for keys that never accepted such a value: a stored one
// that stops fitting its schema silently falls back to the default.
const distinctRateWindows = rateWindows.refine(
  (windows) => new Set(windows.map((w) => w.windowMs)).size === windows.length,
  { message: 'Each window needs its own windowMs' },
);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'a domain like example.com');
const optionalUrl = z.url({ protocol: /^https$/ }).nullable();
const optionalEmail = z.email().nullable();

/** Code floor of the password length (NIST SP 800-63B and the contract schema): never lower. */
/**
 * The default when neither PRODUCT_NAME nor the image file names the product (development). A
 * neutral placeholder, never the real name (check-product-name): settingsProductName treats it as
 * "not set" and reads @app/config/product instead.
 */
export const PRODUCT_NAME_FALLBACK = 'App';

export const PASSWORD_MIN_LENGTH_FLOOR = PASSWORD_MIN_LENGTH;
export const PASSWORD_MIN_LENGTH_CEILING = 64;

function db<T>(definition: Omit<DbDefinition<T>, 'storage'> & { storage?: 'DB' | 'DB+ENV' }) {
  return { storage: 'DB' as const, ...definition } satisfies DbDefinition<T>;
}

function envOnly(definition: Omit<EnvDefinition, 'storage'>) {
  return { storage: 'ENV' as const, ...definition } satisfies EnvDefinition;
}

const API: readonly SettingReader[] = ['api'];
const BOTH: readonly SettingReader[] = ['api', 'worker'];

export const SETTINGS = {
  // A. Registration
  'access.registration_mode': db({
    category: 'A',
    description: 'Who may create an account: anyone, only with an invitation, or nobody.',
    readers: API,
    schema: z.enum(['open', 'invite_only', 'closed']),
    default: () => 'open' as const,
  }),
  'access.email_domain_allowlist': db({
    category: 'A',
    description:
      'Only these email domains may register, with an invitation too; a subdomain is a domain of its own. Empty allows every domain.',
    readers: API,
    schema: z.array(domain).max(500),
    default: (): string[] => [],
  }),
  'access.email_domain_denylist': db({
    category: 'A',
    description:
      'These email domains may not register, with an invitation too; a subdomain is a domain of its own. Wins over the allowed ones.',
    readers: API,
    schema: z.array(domain).max(500),
    default: (): string[] => [],
  }),
  'access.require_email_verification': db({
    notApplied: true,
    category: 'A',
    description: 'A new account must confirm its address before it can work.',
    readers: API,
    schema: z.boolean(),
    default: () => true,
  }),
  'access.login_methods': db({
    notApplied: true,
    category: 'A',
    description: 'Sign-in methods that are on. OAuth keys stay in env.',
    readers: API,
    schema: z
      .object({ password: z.boolean(), emailLink: z.boolean(), github: z.boolean() })
      .strict()
      .refine((methods) => methods.password || methods.emailLink || methods.github, {
        message: 'at least one sign-in method must stay on',
      }),
    default: () => ({ password: true, emailLink: true, github: true }),
  }),
  'access.workspace_creation': db({
    notApplied: true,
    category: 'A',
    description: 'Who may create workspaces.',
    readers: API,
    schema: z.enum(['everyone', 'nobody']),
    default: () => 'everyone' as const,
  }),
  'access.user_cap': db({
    notApplied: true,
    category: 'A',
    description: 'Most active accounts on the instance; null means no cap.',
    readers: API,
    schema: z.number().int().min(1).nullable(),
    default: () => null,
  }),
  'access.invite_ttl_hours': db({
    category: 'A',
    storage: 'DB+ENV',
    description: 'How long a workspace or channel invitation works, in hours.',
    readers: API,
    schema: z
      .number()
      .int()
      .min(1)
      .max(30 * 24),
    default: () => 24,
  }),
  'access.email_verification_ttl_hours': db({
    category: 'A',
    storage: 'DB+ENV',
    description: 'How long the address confirmation letter works, in hours.',
    readers: API,
    schema: z.number().int().min(1).max(168),
    default: () => 24,
  }),
  'access.email_link_ttl_minutes': db({
    category: 'A',
    storage: 'DB+ENV',
    description: 'How long a sign-in link and its code work, in minutes.',
    readers: API,
    schema: z.number().int().min(5).max(60),
    default: () => 15,
  }),
  'access.password_reset_ttl_minutes': db({
    category: 'A',
    storage: 'DB+ENV',
    description: 'How long a password reset link works, in minutes.',
    readers: API,
    schema: z.number().int().min(5).max(120),
    default: () => PASSWORD_RESET_TTL_MINUTES,
  }),

  // B. Mail
  'mail.transport': envOnly({
    category: 'B',
    description: 'Mail transport: resend, smtp, log or disabled.',
    readers: BOTH,
    env: 'MAIL_TRANSPORT',
  }),
  'mail.from': envOnly({
    category: 'B',
    description: 'Sender address; its domain is verified at the provider.',
    readers: BOTH,
    env: 'MAIL_FROM',
  }),
  'mail.smtp_url': envOnly({
    category: 'B',
    description: 'SMTP server URL with credentials.',
    readers: BOTH,
    env: 'SMTP_URL',
    secret: true,
  }),
  'mail.resend_api_key': envOnly({
    category: 'B',
    description: 'Resend API key.',
    readers: BOTH,
    env: 'RESEND_API_KEY',
    secret: true,
  }),
  'product.name': db({
    category: 'B',
    storage: 'DB+ENV',
    description:
      'Product display name in letters and pages. PRODUCT_NAME (the image build arg) is its default, not a lock.',
    readers: BOTH,
    schema: z.string().trim().min(1).max(80),
    default: (env) => env.PRODUCT_NAME ?? productNameFromFile() ?? PRODUCT_NAME_FALLBACK,
  }),
  'mail.reply_to': db({
    notApplied: true,
    category: 'B',
    storage: 'DB+ENV',
    description: 'Reply-To address of system letters; null means none.',
    readers: BOTH,
    schema: optionalEmail,
    default: () => null,
  }),
  'mail.support_address': db({
    notApplied: true,
    category: 'B',
    storage: 'DB+ENV',
    description: 'Support address shown to users; null means none.',
    readers: BOTH,
    schema: optionalEmail,
    default: () => null,
  }),

  // C. Files
  'files.upload_enabled': db({
    notApplied: true,
    category: 'C',
    description: 'Users may upload files.',
    readers: API,
    schema: z.boolean(),
    default: () => true,
  }),
  'files.max_size_mb': db({
    notApplied: true,
    category: 'C',
    description: 'Largest upload in MB; never above FILE_MAX_SIZE_MB_CEILING.',
    readers: API,
    schema: z.number().int().min(1),
    default: (env) => env.FILE_MAX_SIZE_MB_CEILING,
    check: (value, env) =>
      value > env.FILE_MAX_SIZE_MB_CEILING
        ? `must not exceed the infrastructure ceiling of ${String(env.FILE_MAX_SIZE_MB_CEILING)} MB`
        : null,
  }),
  'files.allowed_types': db({
    notApplied: true,
    category: 'C',
    description: 'Allowed MIME types (type/subtype or type/*); empty allows every type.',
    readers: API,
    schema: z
      .array(z.string().regex(/^[a-z]+\/([a-z0-9.+-]+|\*)$/, 'a MIME type like image/png'))
      .max(200),
    default: (): string[] => [],
  }),
  'files.allow_svg': db({
    notApplied: true,
    category: 'C',
    description: 'SVG uploads are allowed (they can carry scripts).',
    readers: API,
    schema: z.boolean(),
    default: () => false,
  }),
  'files.default_quota_mb': db({
    notApplied: true,
    category: 'C',
    description: 'Default storage quota of a workspace in MB; null means no quota.',
    readers: API,
    schema: z.number().int().min(1).nullable(),
    default: () => null,
  }),
  'messages.max_length': db({
    notApplied: true,
    category: 'C',
    description: 'Longest message in characters.',
    readers: API,
    schema: z.number().int().min(100).max(40_000),
    default: () => 40_000,
  }),

  // D. AI (the models chain lives in ai_models, UL-382; keys and the BYOK host list stay in env)
  'ai.enabled': db({
    category: 'D',
    description: 'Global switch of the AI assistant.',
    readers: BOTH,
    requiresReason: true,
    schema: z.boolean(),
    default: () => true,
  }),
  'ai.byok_enabled': db({
    category: 'D',
    description: 'Workspaces may bring their own AI keys.',
    readers: BOTH,
    requiresReason: true,
    schema: z.boolean(),
    default: () => true,
  }),
  'ai.shared_limits': db({
    category: 'D',
    storage: 'DB+ENV',
    description: 'Shared provider limits: requests per minute and per day, background share.',
    readers: BOTH,
    schema: z
      .object({
        rpm: z.number().int().min(1),
        rpd: z.number().int().min(1),
        backgroundShare: z.number().min(0).max(1),
      })
      .strict(),
    default: () => ({ rpm: 20, rpd: 1000, backgroundShare: 0.3 }),
  }),
  'ai.user_limits': db({
    category: 'D',
    storage: 'DB+ENV',
    description:
      'AI requests per user per day and per workspace per day (UTC); 0 means nobody may ask.',
    // Checked when a request is asked for (UL-1074).
    readers: API,
    schema: z
      .object({
        perUserPerDay: z.number().int().min(0),
        perWorkspacePerDay: z.number().int().min(0),
      })
      .strict(),
    default: () => ({ perUserPerDay: 50, perWorkspacePerDay: 500 }),
  }),
  'ai.token_budgets': db({
    category: 'D',
    storage: 'DB+ENV',
    description:
      'AI tokens per user per day and per workspace per day (UTC); null means no limit. A request needs up to 13,000 free.',
    // The api checks them when a request is asked for; the worker only settles what was reserved.
    readers: API,
    schema: z
      .object({
        perUserPerDay: z.number().int().min(0).nullable(),
        perWorkspacePerDay: z.number().int().min(0).nullable(),
      })
      .strict(),
    default: () => ({ perUserPerDay: 300_000, perWorkspacePerDay: 3_000_000 }),
  }),
  'ai.breaker': db({
    category: 'D',
    description: 'Circuit breaker of the AI provider: failures to open it, seconds to retry.',
    readers: BOTH,
    schema: z
      .object({
        failureThreshold: z.number().int().min(1).max(100),
        cooldownSeconds: z.number().int().min(5).max(3600),
      })
      .strict(),
    default: () => ({ failureThreshold: 5, cooldownSeconds: 60 }),
  }),

  // E. Integrations
  'integrations.github_enabled': db({
    notApplied: true,
    category: 'E',
    description: 'GitHub integration is available to every workspace.',
    readers: BOTH,
    schema: z.boolean(),
    default: () => true,
  }),
  'integrations.telegram_enabled': db({
    notApplied: true,
    category: 'E',
    description: 'Telegram integration is available to every workspace.',
    readers: BOTH,
    schema: z.boolean(),
    default: () => true,
  }),
  'integrations.system_webhooks': db({
    notApplied: true,
    category: 'E',
    description: 'System outgoing webhooks: URL and event names.',
    readers: ['worker'],
    schema: z
      .array(
        z
          .object({
            url: z.url({ protocol: /^https$/ }),
            events: z.array(z.string().regex(/^[a-z][a-z0-9_.]*$/)).min(1),
          })
          .strict(),
      )
      .max(20),
    default: (): { url: string; events: string[] }[] => [],
  }),
  'integrations.github_oauth_client_id': envOnly({
    category: 'E',
    description: 'GitHub OAuth App client id.',
    readers: API,
    env: 'GITHUB_OAUTH_CLIENT_ID',
  }),
  'integrations.github_oauth_client_secret': envOnly({
    category: 'E',
    description: 'GitHub OAuth App client secret.',
    readers: API,
    env: 'GITHUB_OAUTH_CLIENT_SECRET',
    secret: true,
  }),

  // F. Push and notifications
  'push.include_message_text': db({
    notApplied: true,
    category: 'F',
    description: 'Push notifications carry the message text (otherwise only who and where).',
    readers: ['worker'],
    schema: z.boolean(),
    default: () => true,
  }),
  'notifications.email_batch_minutes': db({
    notApplied: true,
    category: 'F',
    description: 'Notification letters are batched over this many minutes.',
    readers: ['worker'],
    schema: z
      .number()
      .int()
      .min(1)
      .max(24 * 60),
    default: () => 15,
  }),
  'notifications.mass_mention_threshold': db({
    notApplied: true,
    category: 'F',
    description: '@all and @channel ask for confirmation above this many members.',
    readers: API,
    schema: z.number().int().min(2).max(100_000),
    default: () => 50,
  }),

  // G. Rate limits (the current code constants are the defaults)
  'rate_limits.email_link': db({
    category: 'G',
    storage: 'DB+ENV',
    description: 'Sign-in link requests and code checks.',
    readers: API,
    schema: z
      .object({
        codeAttemptsPerLink: z.number().int().min(1).max(20),
        wrongCodesPerDay: z.number().int().min(1).max(200),
        requestPerEmail: rateWindows,
        requestPerIp: rateWindows,
        verifyPerIp: rateWindows,
      })
      .strict(),
    default: () => ({
      codeAttemptsPerLink: 5,
      wrongCodesPerDay: 15,
      requestPerEmail: [
        { limit: 3, windowMs: 15 * MINUTE },
        { limit: 10, windowMs: DAY },
      ],
      requestPerIp: [
        { limit: 10, windowMs: 15 * MINUTE },
        { limit: 50, windowMs: DAY },
      ],
      verifyPerIp: [{ limit: 30, windowMs: 15 * MINUTE }],
    }),
  }),
  'rate_limits.email_verification': db({
    category: 'G',
    storage: 'DB+ENV',
    description: 'Address confirmation letter resends.',
    readers: API,
    schema: z.object({ resendPerUser: rateWindows, resendPerIp: rateWindows }).strict(),
    default: () => ({
      resendPerUser: [
        { limit: 3, windowMs: 15 * MINUTE },
        { limit: 10, windowMs: DAY },
      ],
      resendPerIp: [
        { limit: 10, windowMs: 15 * MINUTE },
        { limit: 50, windowMs: DAY },
      ],
    }),
  }),
  'rate_limits.ai_request': db({
    category: 'G',
    storage: 'DB+ENV',
    description: 'AI assistant requests per user.',
    readers: API,
    schema: distinctRateWindows,
    default: () => [{ limit: 10, windowMs: 10 * MINUTE }],
  }),
  'rate_limits.password_reset': db({
    category: 'G',
    storage: 'DB+ENV',
    description: 'Password reset letters and token confirmations.',
    readers: API,
    schema: z
      .object({
        requestPerEmail: rateWindows,
        requestPerIp: rateWindows,
        confirmPerIp: rateWindows,
      })
      .strict(),
    default: () => ({
      requestPerEmail: [
        { limit: 3, windowMs: 15 * MINUTE },
        { limit: 10, windowMs: DAY },
      ],
      requestPerIp: [
        { limit: 10, windowMs: 15 * MINUTE },
        { limit: 50, windowMs: DAY },
      ],
      confirmPerIp: [{ limit: 30, windowMs: 15 * MINUTE }],
    }),
  }),
  'rate_limits.github_oauth': db({
    category: 'G',
    storage: 'DB+ENV',
    description: 'GitHub sign-in starts and completions per IP.',
    readers: API,
    schema: z.object({ startPerIp: rateWindows, completePerIp: rateWindows }).strict(),
    default: () => ({
      startPerIp: [{ limit: 20, windowMs: 15 * MINUTE }],
      completePerIp: [{ limit: 30, windowMs: 15 * MINUTE }],
    }),
  }),
  'rate_limits.api': db({
    notApplied: true,
    category: 'G',
    storage: 'DB+ENV',
    description: 'General API requests per minute by IP and by user; null means no limit.',
    readers: API,
    schema: z
      .object({
        perIpPerMinute: z.number().int().min(10).nullable(),
        perUserPerMinute: z.number().int().min(10).nullable(),
      })
      .strict(),
    default: () => ({ perIpPerMinute: null, perUserPerMinute: null }),
  }),

  // H. Maintenance
  'maintenance.enabled': db({
    category: 'H',
    description:
      'Maintenance mode: writes answer 503 (sign-in and the admin keep working), jobs pause.',
    readers: BOTH,
    env: 'MAINTENANCE_MODE',
    requiresReason: true,
    schema: z.boolean(),
    default: () => false,
  }),
  'maintenance.banner': db({
    notApplied: true,
    category: 'H',
    description: 'Maintenance banner text; null hides it.',
    readers: API,
    schema: z.string().trim().min(1).max(500).nullable(),
    default: () => null,
  }),
  'announcement.text': db({
    notApplied: true,
    category: 'H',
    description: 'System announcement shown to everyone; null hides it.',
    readers: API,
    schema: z.string().trim().min(1).max(1000).nullable(),
    default: () => null,
  }),
  'links.terms': db({
    notApplied: true,
    category: 'H',
    description: 'Terms of service URL.',
    readers: API,
    schema: optionalUrl,
    default: () => null,
  }),
  'links.privacy': db({
    notApplied: true,
    category: 'H',
    description: 'Privacy policy URL.',
    readers: API,
    schema: optionalUrl,
    default: () => null,
  }),
  'links.help': db({
    notApplied: true,
    category: 'H',
    description: 'Help centre URL.',
    readers: API,
    schema: optionalUrl,
    default: () => null,
  }),
  'links.security_contact': db({
    notApplied: true,
    category: 'H',
    description: 'Security contact (a mailto: or https: URL).',
    readers: API,
    schema: z.url({ protocol: /^(https|mailto)$/ }).nullable(),
    default: () => null,
  }),
  'legal.tos_version': db({
    notApplied: true,
    category: 'H',
    description: 'Current terms version; raising it asks every user to accept again.',
    readers: API,
    requiresReason: true,
    schema: z.string().trim().min(1).max(32).nullable(),
    default: () => null,
  }),

  // I. Users (user actions are ACT/CLI; the switch below can only turn impersonation off)
  'impersonation.enabled': db({
    category: 'I',
    description:
      'Support sign-in as a user. Can only switch off what IMPERSONATION_ENABLED allows.',
    readers: API,
    requiresReason: true,
    schema: z.boolean(),
    default: (env) => env.IMPERSONATION_ENABLED,
    check: (value, env) =>
      value && !env.IMPERSONATION_ENABLED
        ? 'IMPERSONATION_ENABLED is off in the environment; the admin cannot turn it on'
        : null,
  }),

  // J. Workspaces: actions only (suspend, delete, transfer: UL-564–568), no settings.

  // K. Data
  'retention.message_days': db({
    notApplied: true,
    category: 'K',
    description: 'Messages older than this many days are deleted; null keeps them forever.',
    readers: ['worker'],
    requiresReason: true,
    schema: z.number().int().min(30).nullable(),
    default: () => null,
  }),
  'retention.file_days': db({
    notApplied: true,
    category: 'K',
    description: 'Files older than this many days are deleted; null keeps them forever.',
    readers: ['worker'],
    requiresReason: true,
    schema: z.number().int().min(30).nullable(),
    default: () => null,
  }),
  'retention.keep_pinned': db({
    notApplied: true,
    category: 'K',
    description: 'Retention keeps pinned messages.',
    readers: ['worker'],
    requiresReason: true,
    schema: z.boolean(),
    default: () => true,
  }),
  'retention.audit_log_days': envOnly({
    notApplied: true,
    category: 'K',
    description:
      'Audit journal retention in days; empty keeps it forever. Env only. Not applied yet: the retention job comes with its own ticket.',
    readers: ['worker'],
    env: 'AUDIT_LOG_RETENTION_DAYS',
  }),

  // L. Journal: reading, export and rollback are routes; the journal cannot be turned off.

  // M. Feature flags
  'features.flags': db({
    notApplied: true,
    category: 'M',
    description: 'Feature flags by name: on or off for everyone.',
    readers: BOTH,
    schema: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.boolean()),
    default: (): Record<string, boolean> => ({}),
  }),
  'features.realtime_debug': envOnly({
    category: 'M',
    description: 'Diagnostic realtime room and ping route. Env only.',
    readers: API,
    env: 'REALTIME_DEBUG',
  }),

  // N. Security
  'security.password_min_length': db({
    category: 'N',
    description: `Shortest password; never below ${String(PASSWORD_MIN_LENGTH_FLOOR)}.`,
    readers: API,
    schema: z.number().int().min(PASSWORD_MIN_LENGTH_FLOOR).max(PASSWORD_MIN_LENGTH_CEILING),
    default: () => PASSWORD_MIN_LENGTH_FLOOR,
  }),
  'security.password_breach_check': db({
    category: 'N',
    description: 'New passwords are checked against known breaches.',
    readers: API,
    schema: z.boolean(),
    default: () => true,
  }),
  'security.enforce_two_factor': db({
    notApplied: true,
    category: 'N',
    description: 'Who must turn on 2FA, and the grace period in days.',
    readers: API,
    schema: z
      .object({
        who: z.enum(['nobody', 'workspace_owners', 'everyone']),
        graceDays: z.number().int().min(0).max(90),
      })
      .strict(),
    default: () => ({ who: 'nobody' as const, graceDays: 14 }),
  }),
  'session.refresh_ttl_days': db({
    category: 'N',
    storage: 'DB+ENV',
    description: 'How long a signed-in device stays signed in without use, in days.',
    readers: API,
    schema: z.number().int().min(1).max(90),
    default: () => 7,
  }),
  'session.idle_timeout_minutes': db({
    notApplied: true,
    category: 'N',
    storage: 'DB+ENV',
    description: 'Sign out after this many idle minutes; null means never.',
    readers: API,
    schema: z.number().int().min(5).nullable(),
    default: () => null,
  }),
  'security.admin_mode_ttl_minutes': envOnly({
    category: 'N',
    description: 'How long one TOTP opens Admin Mode. Env only (ADR-0007 §4).',
    readers: API,
    env: 'ADMIN_MODE_TTL_MINUTES',
  }),
  'security.admin_ip_allowlist': envOnly({
    notApplied: true,
    category: 'N',
    description:
      'IPs or CIDRs that may reach /admin. Env only. Not enforced yet: the admin guard comes with its own ticket.',
    readers: API,
    env: 'ADMIN_IP_ALLOWLIST',
  }),
  'security.impersonation_allowed': envOnly({
    category: 'N',
    description: 'Whether support sign-in as a user exists at all. Env only.',
    readers: API,
    env: 'IMPERSONATION_ENABLED',
  }),
  'security.jwt_access_secret': envOnly({
    category: 'N',
    description: 'Access token signing key.',
    readers: API,
    env: 'JWT_ACCESS_SECRET',
    secret: true,
  }),
  'security.two_factor_encryption_key': envOnly({
    category: 'N',
    description: '2FA secrets encryption key ring (versioned; the first key is current).',
    readers: API,
    env: 'TWO_FACTOR_ENCRYPTION_KEYS',
    // Until a deployment migrates, the singular key alone is the ring's v1 (UL-482).
    legacyEnv: 'TWO_FACTOR_ENCRYPTION_KEY',
    secret: true,
  }),

  // O. Observability
  'observability.log_level': envOnly({
    category: 'O',
    description: 'Log level. Env only.',
    readers: BOTH,
    env: 'API_LOG_LEVEL',
  }),
  'observability.metrics_enabled': envOnly({
    category: 'O',
    description: 'Prometheus metrics endpoint. Env only.',
    readers: API,
    env: 'API_METRICS_ENABLED',
  }),
  'observability.sentry_dsn': envOnly({
    category: 'O',
    description: 'Error reporting DSN.',
    readers: BOTH,
    env: 'SENTRY_DSN',
    secret: true,
  }),
  'observability.grafana_url': db({
    notApplied: true,
    category: 'O',
    description: 'Link to Grafana in the admin.',
    readers: API,
    schema: optionalUrl,
    default: () => null,
  }),
  'observability.glitchtip_url': db({
    notApplied: true,
    category: 'O',
    description: 'Link to GlitchTip in the admin.',
    readers: API,
    schema: optionalUrl,
    default: () => null,
  }),
} satisfies Record<string, SettingDefinition>;

export type SettingKey = keyof typeof SETTINGS;
type Registry = typeof SETTINGS;

/** The value type of a `DB` / `DB+ENV` key. */
export type SettingValue<K extends SettingKey> =
  Registry[K] extends DbDefinition<infer T> ? T : unknown;

/** Keys stored in the database (and so changeable from the admin). */
export type DbSettingKey = {
  [K in SettingKey]: Registry[K] extends { storage: 'ENV' } ? never : K;
}[SettingKey];

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(SETTINGS, key);
}

export function definitionOf(key: SettingKey): SettingDefinition {
  return SETTINGS[key];
}

/** The env variable that locks a database key. */
export function envNameOf(key: SettingKey): string {
  const definition = definitionOf(key);
  if (definition.storage === 'ENV') return definition.env;
  return definition.env ?? `SETTING_${key.toUpperCase().replaceAll('.', '__')}`;
}
