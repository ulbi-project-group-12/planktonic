import { z } from 'zod';
import { TwoFactorCodeSchema } from './auth/two-factor.js';

/**
 * `POST /api/admin/mode`: opens Admin Mode for the current session (ADR-0007 §4) with a fresh
 * authenticator code or one recovery code, exactly like the second sign-in step.
 */
export const AdminModeEnterRequestSchema = z.object({ code: TwoFactorCodeSchema });

export type AdminModeEnterRequest = z.infer<typeof AdminModeEnterRequestSchema>;

/** Admin Mode of the current session: `GET`, `POST` and `DELETE /api/admin/mode`. */
export const AdminModeResponseSchema = z.object({
  active: z.boolean().meta({ description: 'Platform routes serve this session right now.' }),
  expiresAt: z.iso.datetime().nullable().meta({
    description: 'When the mode ends on its own, UTC; null while it is closed.',
  }),
});

export type AdminModeResponse = z.infer<typeof AdminModeResponseSchema>;

export const AUDIT_LOG_PAGE_LIMIT = 100;
export const AUDIT_LOG_DEFAULT_PAGE_SIZE = 50;

/** Dotted lower-case action, optionally ending in `.*` for "this action and everything under it". */
const AUDIT_ACTION_FILTER = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*(\.\*)?$/;

export const AuditActorKind = z.enum(['USER', 'CLI', 'SYSTEM']);

export type AuditActorKind = z.infer<typeof AuditActorKind>;

/** Dotted lower-case target type (`setting`, `session`, `user`, `impersonation`). */
const AUDIT_TARGET_TYPE_FILTER = /^[a-z][a-z0-9_]*$/;

/** The filters `GET /api/admin/audit` and `POST /api/admin/audit/export` share. */
const auditLogFilters = {
  actor: z.uuid().optional(),
  actorKind: AuditActorKind.optional(),
  action: z.string().max(128).regex(AUDIT_ACTION_FILTER).optional(),
  /** Rows about this kind of object (the `setting` of `settings.update`, …). */
  targetType: z.string().max(64).regex(AUDIT_TARGET_TYPE_FILTER).optional(),
  /** Rows about this object; only read together with `targetType`. */
  targetId: z.string().min(1).max(256).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
} as const;

const auditPeriodOrdered = (query: { from?: string; to?: string }) =>
  query.from === undefined ||
  query.to === undefined ||
  new Date(query.from).getTime() < new Date(query.to).getTime();

const auditPeriodIssue = { message: 'from must be earlier than to', path: ['to'] };

/**
 * Query of `GET /api/admin/audit` (UL-542): read-only, newest first, keyset-paged. Every field
 * arrives as a string; unknown keys are dropped, not rejected (caches and proxies add their own).
 *
 * - `actor`: rows by this user (the real admin, even inside an impersonation).
 * - `actorKind`: `USER`, `CLI` or `SYSTEM`.
 * - `action`: an exact action (`admin_mode.enter`) or a prefix ending in `.*` (`admin_mode.*`).
 * - `targetType` + `targetId`: rows about one object (e.g. `setting` + `files.max_size_mb`).
 * - `from` (inclusive) and `to` (exclusive): the period, ISO 8601 with an offset.
 * - `before`: the `nextCursor` of the previous page.
 * - `limit`: page size, `1..AUDIT_LOG_PAGE_LIMIT`, default `AUDIT_LOG_DEFAULT_PAGE_SIZE`.
 */
export const AuditLogQuerySchema = z
  .object({
    ...auditLogFilters,
    before: z.uuid().optional(),
    limit: z
      .string()
      .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
      .max(3)
      .transform(Number)
      .pipe(z.number().max(AUDIT_LOG_PAGE_LIMIT))
      .default(AUDIT_LOG_DEFAULT_PAGE_SIZE),
  })
  .refine(auditPeriodOrdered, auditPeriodIssue);

/** The query as the client writes it (strings), before parsing. */
export type AuditLogQueryInput = z.input<typeof AuditLogQuerySchema>;
/** The parsed query: `limit` is a number with its default applied. */
export type AuditLogQuery = z.output<typeof AuditLogQuerySchema>;

/** At most this many rows in one export file, newest first. */
export const AUDIT_LOG_EXPORT_LIMIT = 10_000;

/**
 * Body of `POST /api/admin/audit/export` (UL-546): the same filters as the journal page, the
 * whole result set back as one file. The export itself is journaled (`audit.export`).
 */
export const AuditLogExportRequestSchema = z
  .object(auditLogFilters)
  .refine(auditPeriodOrdered, auditPeriodIssue);

export type AuditLogExportRequest = z.infer<typeof AuditLogExportRequestSchema>;

/** The file body travels inside JSON: the client's fetch layer has no text/csv path. */
export const AuditLogExportResponseSchema = z.object({
  csv: z.string().meta({
    description: `The filtered journal as CSV, newest first, at most AUDIT_LOG_EXPORT_LIMIT rows.`,
  }),
  filename: z.string().meta({ description: 'Suggested download name, e.g. audit-2026-12-17.csv' }),
});

export type AuditLogExportResponse = z.infer<typeof AuditLogExportResponseSchema>;

/** One journal row. `before`, `after` and `meta` were masked when written (no secrets, no texts). */
export const AuditLogEntrySchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  actorKind: AuditActorKind,
  actorUserId: z.uuid().nullable(),
  subjectUserId: z.uuid().nullable(),
  impersonationId: z.uuid().nullable(),
  sessionId: z.uuid().nullable(),
  action: z.string(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  before: z.unknown().meta({ description: 'Masked value before the change; null when none.' }),
  after: z.unknown().meta({ description: 'Masked value after the change; null when none.' }),
  reason: z.string().nullable(),
  requestId: z.string().nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  meta: z
    .unknown()
    .meta({ description: 'Extra identifiers (CLI: host, OS user); null when none.' }),
});

export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;

export const AuditLogPageResponseSchema = z.object({
  entries: z.array(AuditLogEntrySchema),
  nextCursor: z.uuid().nullable().meta({
    description: 'Pass as `before` for the next (older) page; null on the last page.',
  }),
});

export type AuditLogPageResponse = z.infer<typeof AuditLogPageResponseSchema>;

/** Where a setting's current value comes from (ADR-0007 §5: env → database → default). */
export const SettingSource = z.enum(['env', 'db', 'default']);

export type SettingSource = z.infer<typeof SettingSource>;

/** One system setting as `GET /api/admin/settings` shows it (UL-545). */
export const SystemSettingSchema = z.object({
  key: z.string().meta({ example: 'access.registration_mode' }),
  category: z
    .enum(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O'])
    .meta({ description: 'Category of the platform admin rights table (A Registration … O).' }),
  categoryName: z.string(),
  description: z.string(),
  storage: z.enum(['ENV', 'DB', 'DB+ENV']),
  value: z.unknown().meta({
    description: 'Current value. A secret is never sent: null, with `isSet` telling if it exists.',
  }),
  defaultValue: z.unknown().meta({ description: 'The default from code; null for ENV keys.' }),
  source: SettingSource,
  lockedByEnv: z.boolean().meta({
    description: 'An env variable sets the value: the admin cannot change it (PUT answers 409).',
  }),
  readOnly: z.boolean().meta({ description: 'ENV keys and keys locked by env.' }),
  notApplied: z.boolean().meta({
    description:
      'No code reads this setting yet: it changes nothing, and saving a value is rejected (409 settings.not_applied). Restoring a record with no override before it still removes a stored value.',
  }),
  secret: z.boolean(),
  isSet: z.boolean().meta({ description: 'For ENV keys: the variable has a value.' }),
  env: z.string().nullable().meta({ description: 'The env variable that sets or locks it.' }),
  requiresReason: z.boolean(),
  version: z.number().int().nullable().meta({ description: 'Database override version.' }),
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: z.uuid().nullable(),
});

export type SystemSetting = z.infer<typeof SystemSettingSchema>;

export const SystemSettingsResponseSchema = z.object({ settings: z.array(SystemSettingSchema) });

export type SystemSettingsResponse = z.infer<typeof SystemSettingsResponseSchema>;

export const SystemSettingKeyParamsSchema = z.object({
  key: z
    .string()
    .max(128)
    .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/),
});

export type SystemSettingKeyParams = z.infer<typeof SystemSettingKeyParamsSchema>;

const settingReason = z.string().trim().min(3).max(2000).optional().meta({
  description: 'Why: required for keys with `requiresReason`; kept in the audit journal.',
});

/** `PUT /api/admin/settings/:key`: the new value, checked by the key's schema in the registry. */
export const UpdateSystemSettingRequestSchema = z.object({
  value: z.unknown().refine((value) => value !== undefined, { message: 'value is required' }),
  reason: settingReason,
});

export type UpdateSystemSettingRequest = z.infer<typeof UpdateSystemSettingRequestSchema>;

/** `POST /api/admin/settings/restore`: write back the `before` value of an audit record. */
export const RestoreSystemSettingRequestSchema = z.object({
  auditId: z.uuid(),
  reason: settingReason,
});

export type RestoreSystemSettingRequest = z.infer<typeof RestoreSystemSettingRequestSchema>;

/** Impersonation lasts at most this long (ADR-0007 §7.1), and never past the admin's Admin Mode. */
export const IMPERSONATION_MAX_MINUTES = 30;

/** `POST /api/admin/impersonations` (UL-550, ADR-0007 §7): sign in as a user, read-only. */
export const StartImpersonationRequestSchema = z.object({
  userId: z.uuid(),
  reason: z.string().trim().min(3).max(500).meta({ description: 'Why; kept in the journal.' }),
  ticketRef: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .meta({ description: 'The support ticket this sign-in answers.' }),
});

export type StartImpersonationRequest = z.infer<typeof StartImpersonationRequestSchema>;

export const StartImpersonationResponseSchema = z.object({
  impersonationId: z.uuid(),
  handoff: z.string().meta({
    description:
      'One-time ticket for `POST /api/auth/impersonation/exchange`, valid one minute. Never put it in a URL.',
  }),
  expiresAt: z.iso.datetime(),
});

export type StartImpersonationResponse = z.infer<typeof StartImpersonationResponseSchema>;

export const ImpersonationIdParamsSchema = z.object({ impersonationId: z.uuid() });

export type ImpersonationIdParams = z.infer<typeof ImpersonationIdParamsSchema>;

export const ExchangeImpersonationRequestSchema = z.object({
  handoff: z.string().min(16).max(256),
});

export type ExchangeImpersonationRequest = z.infer<typeof ExchangeImpersonationRequestSchema>;

/** The impersonation session's access token: no refresh token exists for it. */
export const ExchangeImpersonationResponseSchema = z.object({
  accessToken: z.string(),
  expiresAt: z.iso.datetime(),
});

export type ExchangeImpersonationResponse = z.infer<typeof ExchangeImpersonationResponseSchema>;

/** `GET /api/auth/impersonation`: what the impersonation session itself is. */
export const ImpersonationStatusResponseSchema = z.object({
  impersonationId: z.uuid(),
  userId: z.uuid(),
  adminName: z.string(),
  reason: z.string(),
  ticketRef: z.string(),
  startedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

export type ImpersonationStatusResponse = z.infer<typeof ImpersonationStatusResponseSchema>;
