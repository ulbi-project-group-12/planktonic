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

/**
 * Query of `GET /api/admin/audit` (UL-542): read-only, newest first, keyset-paged. Every field
 * arrives as a string; unknown keys are dropped, not rejected (caches and proxies add their own).
 *
 * - `actor`: rows by this user (the real admin, even inside an impersonation).
 * - `actorKind`: `USER`, `CLI` or `SYSTEM`.
 * - `action`: an exact action (`admin_mode.enter`) or a prefix ending in `.*` (`admin_mode.*`).
 * - `from` (inclusive) and `to` (exclusive): the period, ISO 8601 with an offset.
 * - `before`: the `nextCursor` of the previous page.
 * - `limit`: page size, `1..AUDIT_LOG_PAGE_LIMIT`, default `AUDIT_LOG_DEFAULT_PAGE_SIZE`.
 */
export const AuditLogQuerySchema = z
  .object({
    actor: z.uuid().optional(),
    actorKind: AuditActorKind.optional(),
    action: z.string().max(128).regex(AUDIT_ACTION_FILTER).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    before: z.uuid().optional(),
    limit: z
      .string()
      .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
      .max(3)
      .transform(Number)
      .pipe(z.number().max(AUDIT_LOG_PAGE_LIMIT))
      .default(AUDIT_LOG_DEFAULT_PAGE_SIZE),
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      new Date(query.from).getTime() < new Date(query.to).getTime(),
    { message: 'from must be earlier than to', path: ['to'] },
  );

/** The query as the client writes it (strings), before parsing. */
export type AuditLogQueryInput = z.input<typeof AuditLogQuerySchema>;
/** The parsed query: `limit` is a number with its default applied. */
export type AuditLogQuery = z.output<typeof AuditLogQuerySchema>;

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
