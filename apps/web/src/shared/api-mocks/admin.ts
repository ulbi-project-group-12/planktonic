import {
  type AdminModeResponse,
  AdminModeEnterRequestSchema,
  type AdminStatsResponse,
  AdminUserSchema,
  AdminUserActionRequestSchema,
  AdminUsersQuerySchema,
  AdminWorkspaceSchema,
  AdminWorkspacesQuerySchema,
  AUDIT_LOG_EXPORT_LIMIT,
  type AuditLogEntry,
  AuditLogExportRequestSchema,
  AuditLogQuerySchema,
  RestoreSystemSettingRequestSchema,
  type SystemSetting,
  toValidationIssue,
  UpdateSystemSettingRequestSchema,
  type ValidationErrorResponse,
} from '@app/contracts';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { HttpResponse, http } from 'msw';
import { z } from 'zod';
import { uuidv7 } from '../lib/uuidv7';
import {
  defaultAdminStats,
  defaultAdminUsers,
  defaultAdminWorkspaces,
  type MockAdminUser,
  type MockAdminWorkspace,
} from './admin-directory';

/** The mock's own validation 400, shaped like the api's (`app.setup.ts`). */
function validationFailed(issues: readonly z.core.$ZodIssue[]) {
  const body: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: 'Validation failed',
    issues: issues.map((issue) => toValidationIssue(issue)),
  };
  return HttpResponse.json(body, { status: 400 });
}

/** The code the mock accepts for Admin Mode; any other well-formed code is wrong. */
export const MOCK_ADMIN_CODE = '246810';

/** This code answers the api's 429 — for the rate-limit state of the enter screen. */
export const MOCK_ADMIN_RATE_LIMITED_CODE = '000000';

const MOCK_ADMIN_ID = '019a8f00-0000-7000-8000-00000000aa01';
const MOCK_SESSION_ID = '019a8f00-0000-7000-8000-00000000bb02';

export interface MockAdminOptions {
  /**
   * The caller's platform role. 'user' (the default) answers 404 to every `/api/admin/*` route,
   * exactly like the api does for an account without `platform_role` (ADR-0007 §2).
   */
  role?: 'user' | 'platform_admin';
  /** How long one `POST /admin/mode` opens the mode; the api's env default is one hour. */
  modeTtlMinutes?: number;
  /**
   * The mode is open until this moment from the start — for tests that need the admin chrome
   * without re-entering a code, or an already/almost expired mode.
   */
  modeUntil?: Date;
  /** Seed journal rows (impersonation sessions, older pages) before any the test creates. */
  audit?: readonly AuditLogEntry[];
  /** The platform's users, workspaces and counters (UL-564); a few rows by default. */
  users?: readonly MockAdminUser[];
  workspaces?: readonly MockAdminWorkspace[];
  stats?: AdminStatsResponse;
}

const contains = (text: string, q: string) => text.toLowerCase().includes(q.toLowerCase());
const byName = (a: { name: string; id: string }, b: { name: string; id: string }) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);

/** Where a row stands in the list, as the api's cursor holds it (`admin-workspaces.cursor.ts`). */
interface Position {
  sort: string;
  value?: string | number;
  id: string;
}

function positionOf(row: MockAdminWorkspace, sort: string): Position {
  if (sort === 'name') return { sort, value: row.name.toLowerCase(), id: row.id };
  if (sort === 'members') return { sort, value: row.memberCount, id: row.id };
  if (sort === 'storage') return { sort, value: row.fileBytes, id: row.id };
  return { sort, id: row.id };
}

/** Negative when `a` comes first: names rise, everything else falls. */
function comparePositions(a: Position, b: Position): number {
  if (a.sort === 'name') {
    return String(a.value).localeCompare(String(b.value)) || a.id.localeCompare(b.id);
  }
  const [left, right] = [BigInt(a.value ?? 0), BigInt(b.value ?? 0)];
  if (left !== right) return left > right ? -1 : 1;
  return b.id.localeCompare(a.id);
}

/** The api seals its cursor; here it is only encoded. A name may be in any script. */
function encodeCursor(position: Position): string {
  const bytes = new TextEncoder().encode(JSON.stringify(position));
  const text = btoa(String.fromCharCode(...bytes));
  return text.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The position in a cursor of this `sort`, or null for any other string. */
function decodeCursor(cursor: string, sort: string): Position | null {
  try {
    const text = atob(cursor.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(text, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Position | null;
    return parsed?.sort === sort && typeof parsed.id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

type SettingCategory = SystemSetting['category'];

interface MockSetting {
  key: string;
  /** Nothing reads the key yet (UL-919): the api answers 409 settings.not_applied to a write. */
  notApplied?: boolean;
  category: SettingCategory;
  categoryName: string;
  description: string;
  storage: 'ENV' | 'DB' | 'DB+ENV';
  /** The default from code; null for ENV keys. */
  defaultValue: unknown;
  /** The current resolved value (overridden when a PUT happened). */
  value: unknown;
  env: string | null;
  secret?: boolean;
  /** For ENV keys: the variable holds a value (a secret's value itself never leaves the api). */
  isSet?: boolean;
  lockedByEnv?: boolean;
  requiresReason?: boolean;
  /** The database override, when a PUT wrote one; null while the value resolves elsewhere. */
  override: { value: unknown; version: number; updatedAt: string } | null;
  /** A light shape check for the mock; the api's registry zod schema is the real one. */
  check?: (value: unknown) => boolean;
}

const isBoolean = (value: unknown) => typeof value === 'boolean';
const isInt = (value: unknown) => Number.isInteger(value);
const isNullableInt = (value: unknown) => value === null || Number.isInteger(value);
const isString = (value: unknown) => typeof value === 'string';
const isNullableString = (value: unknown) => value === null || typeof value === 'string';
const isStringArray = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');
const isObject = (value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Enough of every registry shape to drive the settings screens (UL-546). */
function mockSettings(): MockSetting[] {
  return [
    {
      key: 'access.registration_mode',
      category: 'A',
      categoryName: 'Registration',
      description: 'Who may create an account: anyone, only with an invitation, or nobody.',
      storage: 'DB',
      defaultValue: 'open',
      value: 'open',
      env: 'SETTING_ACCESS__REGISTRATION_MODE',
      override: null,
      check: (value) => ['open', 'invite_only', 'closed'].includes(value as string),
    },
    {
      key: 'access.email_domain_allowlist',
      category: 'A',
      categoryName: 'Registration',
      description:
        'Only these email domains may register, with an invitation too; a subdomain is a domain of its own. Empty allows every domain.',
      storage: 'DB',
      defaultValue: [],
      value: [],
      env: 'SETTING_ACCESS__EMAIL_DOMAIN_ALLOWLIST',
      override: null,
      check: isStringArray,
    },
    {
      key: 'access.require_email_verification',
      notApplied: true,
      category: 'A',
      categoryName: 'Registration',
      description: 'A new account must confirm its address before it can work.',
      storage: 'DB',
      defaultValue: true,
      value: true,
      env: 'SETTING_ACCESS__REQUIRE_EMAIL_VERIFICATION',
      override: null,
      check: isBoolean,
    },
    {
      key: 'access.user_cap',
      notApplied: true,
      category: 'A',
      categoryName: 'Registration',
      description: 'Most active accounts on the instance; null means no cap.',
      storage: 'DB',
      defaultValue: null,
      value: null,
      env: 'SETTING_ACCESS__USER_CAP',
      override: null,
      check: isNullableInt,
    },
    {
      key: 'access.login_methods',
      notApplied: true,
      category: 'A',
      categoryName: 'Registration',
      description: 'Sign-in methods that are on. OAuth keys stay in env.',
      storage: 'DB',
      defaultValue: { password: true, emailLink: true, github: true },
      value: { password: true, emailLink: true, github: true },
      env: 'SETTING_ACCESS__LOGIN_METHODS',
      override: null,
      check: isObject,
    },
    {
      key: 'access.invite_ttl_hours',
      category: 'A',
      categoryName: 'Registration',
      description: 'How long a workspace or channel invitation works, in hours.',
      storage: 'DB+ENV',
      defaultValue: 24,
      value: 24,
      env: 'SETTING_ACCESS__INVITE_TTL_HOURS',
      override: null,
      check: isInt,
    },
    {
      key: 'mail.transport',
      category: 'B',
      categoryName: 'Mail',
      description: 'Mail transport: resend, smtp, log or disabled.',
      storage: 'ENV',
      defaultValue: null,
      value: 'log',
      env: 'MAIL_TRANSPORT',
      lockedByEnv: true,
      override: null,
    },
    {
      key: 'mail.smtp_url',
      category: 'B',
      categoryName: 'Mail',
      description: 'SMTP server URL with credentials.',
      storage: 'ENV',
      defaultValue: null,
      value: null,
      env: 'SMTP_URL',
      secret: true,
      isSet: true,
      lockedByEnv: true,
      override: null,
    },
    {
      key: 'product.name',
      category: 'B',
      categoryName: 'Mail',
      description: 'Product display name in letters and pages.',
      storage: 'DB+ENV',
      defaultValue: PRODUCT_DISPLAY_NAME,
      value: PRODUCT_DISPLAY_NAME,
      env: 'PRODUCT_NAME',
      override: null,
      check: isString,
    },
    {
      key: 'files.upload_enabled',
      notApplied: true,
      category: 'C',
      categoryName: 'Files',
      description: 'Users may upload files.',
      storage: 'DB',
      defaultValue: true,
      value: true,
      env: 'SETTING_FILES__UPLOAD_ENABLED',
      override: null,
      check: isBoolean,
    },
    {
      key: 'files.max_size_mb',
      notApplied: true,
      category: 'C',
      categoryName: 'Files',
      description: 'Largest upload in MB; never above FILE_MAX_SIZE_MB_CEILING.',
      storage: 'DB',
      defaultValue: 100,
      value: 100,
      env: 'SETTING_FILES__MAX_SIZE_MB',
      lockedByEnv: true,
      override: null,
      check: isInt,
    },
    {
      key: 'files.allowed_types',
      notApplied: true,
      category: 'C',
      categoryName: 'Files',
      description: 'Allowed MIME types (type/subtype or type/*); empty allows every type.',
      storage: 'DB',
      defaultValue: [],
      value: [],
      env: 'SETTING_FILES__ALLOWED_TYPES',
      override: null,
      check: isStringArray,
    },
    {
      key: 'ai.enabled',
      category: 'D',
      categoryName: 'AI',
      description: 'Global switch of the AI assistant.',
      storage: 'DB',
      defaultValue: true,
      value: true,
      env: 'SETTING_AI__ENABLED',
      requiresReason: true,
      override: null,
      check: isBoolean,
    },
    {
      key: 'ai.shared_limits',
      category: 'D',
      categoryName: 'AI',
      description: 'Shared provider limits: requests per minute and per day, background share.',
      storage: 'DB+ENV',
      defaultValue: { rpm: 20, rpd: 1000, backgroundShare: 0.3 },
      value: { rpm: 20, rpd: 1000, backgroundShare: 0.3 },
      env: 'SETTING_AI__SHARED_LIMITS',
      override: null,
      check: isObject,
    },
    {
      key: 'integrations.github_enabled',
      notApplied: true,
      category: 'E',
      categoryName: 'Integrations',
      description: 'GitHub integration is available to every workspace.',
      storage: 'DB',
      defaultValue: true,
      value: true,
      env: 'SETTING_INTEGRATIONS__GITHUB_ENABLED',
      override: null,
      check: isBoolean,
    },
    {
      key: 'push.include_message_text',
      notApplied: true,
      category: 'F',
      categoryName: 'Push and notifications',
      description: 'Push notifications carry the message text (otherwise only who and where).',
      storage: 'DB',
      defaultValue: true,
      value: true,
      env: 'SETTING_PUSH__INCLUDE_MESSAGE_TEXT',
      override: null,
      check: isBoolean,
    },
    {
      key: 'rate_limits.api',
      notApplied: true,
      category: 'G',
      categoryName: 'Rate limits',
      description: 'General API requests per minute by IP and by user; null means no limit.',
      storage: 'DB+ENV',
      defaultValue: { perIpPerMinute: null, perUserPerMinute: null },
      value: { perIpPerMinute: null, perUserPerMinute: null },
      env: 'SETTING_RATE_LIMITS__API',
      override: null,
      check: isObject,
    },
    {
      key: 'maintenance.enabled',
      category: 'H',
      categoryName: 'Maintenance',
      description:
        'Maintenance mode: writes answer 503 (sign-in and the admin keep working), jobs pause.',
      storage: 'DB',
      defaultValue: false,
      value: false,
      env: 'MAINTENANCE_MODE',
      requiresReason: true,
      override: null,
      check: isBoolean,
    },
    {
      key: 'announcement.text',
      notApplied: true,
      category: 'H',
      categoryName: 'Maintenance',
      description: 'System announcement shown to everyone; null hides it.',
      storage: 'DB',
      defaultValue: null,
      value: null,
      env: 'SETTING_ANNOUNCEMENT__TEXT',
      override: null,
      check: isNullableString,
    },
    {
      key: 'impersonation.enabled',
      category: 'I',
      categoryName: 'Users',
      description:
        'Support sign-in as a user. Can only switch off what IMPERSONATION_ENABLED allows.',
      storage: 'DB',
      defaultValue: false,
      value: false,
      env: 'IMPERSONATION_ENABLED',
      requiresReason: true,
      override: null,
      check: isBoolean,
    },
    {
      key: 'retention.message_days',
      notApplied: true,
      category: 'K',
      categoryName: 'Data',
      description: 'Messages older than this many days are deleted; null keeps them forever.',
      storage: 'DB',
      defaultValue: null,
      value: null,
      env: 'SETTING_RETENTION__MESSAGE_DAYS',
      requiresReason: true,
      override: null,
      check: isNullableInt,
    },
    {
      key: 'features.flags',
      notApplied: true,
      category: 'M',
      categoryName: 'Feature flags',
      description: 'Feature flags by name: on or off for everyone.',
      storage: 'DB',
      defaultValue: {},
      value: {},
      env: 'SETTING_FEATURES__FLAGS',
      override: null,
      check: isObject,
    },
    {
      key: 'security.enforce_two_factor',
      notApplied: true,
      category: 'N',
      categoryName: 'Security',
      description: 'Who must turn on 2FA, and the grace period in days.',
      storage: 'DB',
      defaultValue: { who: 'nobody', graceDays: 14 },
      value: { who: 'nobody', graceDays: 14 },
      env: 'SETTING_SECURITY__ENFORCE_TWO_FACTOR',
      override: null,
      check: isObject,
    },
    {
      key: 'security.password_breach_check',
      category: 'N',
      categoryName: 'Security',
      description: 'New passwords are checked against known breaches.',
      storage: 'DB',
      defaultValue: true,
      value: true,
      env: 'SETTING_SECURITY__PASSWORD_BREACH_CHECK',
      override: null,
      check: isBoolean,
    },
    {
      key: 'security.jwt_access_secret',
      category: 'N',
      categoryName: 'Security',
      description: 'Access token signing key.',
      storage: 'ENV',
      defaultValue: null,
      value: null,
      env: 'JWT_ACCESS_SECRET',
      secret: true,
      isSet: true,
      lockedByEnv: true,
      override: null,
    },
    {
      key: 'observability.grafana_url',
      notApplied: true,
      category: 'O',
      categoryName: 'Observability',
      description: 'Link to Grafana in the admin.',
      storage: 'DB',
      defaultValue: null,
      value: null,
      env: 'SETTING_OBSERVABILITY__GRAFANA_URL',
      override: null,
      check: isNullableString,
    },
  ];
}

function viewOf(setting: MockSetting): SystemSetting {
  const common = {
    key: setting.key,
    category: setting.category,
    categoryName: setting.categoryName,
    description: setting.description,
    storage: setting.storage,
    notApplied: setting.notApplied === true,
    env: setting.env,
    requiresReason: setting.requiresReason === true,
  };
  if (setting.storage === 'ENV') {
    const secret = setting.secret === true;
    return {
      ...common,
      // A secret never leaves the api: null, with isSet telling whether the variable exists.
      value: secret ? null : (setting.value ?? null),
      defaultValue: null,
      source: 'env',
      lockedByEnv: true,
      readOnly: true,
      secret,
      isSet: setting.isSet ?? (setting.value !== null && setting.value !== undefined),
      version: null,
      updatedAt: null,
      updatedBy: null,
    };
  }
  const locked = setting.lockedByEnv === true;
  return {
    ...common,
    value: setting.value,
    defaultValue: setting.defaultValue,
    source: setting.override ? 'db' : locked ? 'env' : 'default',
    lockedByEnv: locked,
    readOnly: locked,
    secret: false,
    isSet: true,
    version: setting.override?.version ?? null,
    updatedAt: setting.override?.updatedAt ?? null,
    updatedBy: setting.override ? MOCK_ADMIN_ID : null,
  };
}

type SettingState = { overridden: false } | { overridden: true; value: unknown };

function stateOf(setting: MockSetting): SettingState {
  return setting.override === null
    ? { overridden: false }
    : { overridden: true, value: setting.override.value };
}

function httpError(
  status: number,
  code: string,
  message: string,
): ReturnType<typeof HttpResponse.json> {
  const error =
    status === 403
      ? 'Forbidden'
      : status === 404
        ? 'Not Found'
        : status === 409
          ? 'Conflict'
          : 'Bad Request';
  return HttpResponse.json({ statusCode: status, code, message, error }, { status });
}

/**
 * The platform admin routes (UL-546) over in-memory state. The default set answers 404 to
 * everything `/api/admin/*` (the api does the same for an account without `platform_role`);
 * `server.use(...createAdminHandlers({ role: 'platform_admin' }))` opens the area for one test
 * or story. State is per handler set: the mode, overrides and journal of one test never leak
 * into another.
 */
export function createAdminHandlers(options: MockAdminOptions = {}) {
  const role = options.role ?? 'user';
  const ttlMs = (options.modeTtlMinutes ?? 60) * 60_000;
  const settings = mockSettings();
  // The journal is newest first and uuidv7 ids order like the writes; the caller may seed rows
  // in any order.
  const entries: AuditLogEntry[] = [...(options.audit ?? [])].sort((a, b) =>
    b.id.localeCompare(a.id),
  );
  let modeUntil: Date | null = options.modeUntil ?? null;
  const users = [...(options.users ?? defaultAdminUsers())];
  const workspaces = [...(options.workspaces ?? defaultAdminWorkspaces())];
  let stats = options.stats ?? defaultAdminStats();

  /** Every platform route answers 404 to a non-admin, whatever the method or the path. */
  const hidden = (request: Request) =>
    role === 'platform_admin'
      ? null
      : HttpResponse.json(
          {
            statusCode: 404,
            code: 'resource.not_found',
            message: `Cannot ${request.method} ${new URL(request.url).pathname}`,
            error: 'Not Found',
          },
          { status: 404 },
        );

  /** Journal routes need the mode open: 403 `platform.admin_mode_required` while it is closed. */
  const guarded = (request: Request) => {
    const denied = hidden(request);
    if (denied) return denied;
    const open = modeUntil !== null && modeUntil.getTime() > Date.now();
    return open ? null : httpError(403, 'platform.admin_mode_required', 'Admin Mode is not open');
  };

  const modeResponse = (): AdminModeResponse => {
    const open = modeUntil !== null && modeUntil.getTime() > Date.now();
    return { active: open, expiresAt: open && modeUntil ? modeUntil.toISOString() : null };
  };

  const record = (action: string, entry: Partial<AuditLogEntry> = {}): AuditLogEntry => {
    const row: AuditLogEntry = {
      id: uuidv7(),
      createdAt: new Date().toISOString(),
      actorKind: 'USER',
      actorUserId: MOCK_ADMIN_ID,
      subjectUserId: null,
      impersonationId: null,
      sessionId: MOCK_SESSION_ID,
      action,
      targetType: null,
      targetId: null,
      before: null,
      after: null,
      reason: null,
      requestId: null,
      ip: null,
      userAgent: null,
      meta: null,
      ...entry,
    };
    // The journal is newest first by id, like the api's keyset: two rows written in one
    // millisecond have random uuidv7 tails, so sort rather than trust the insertion order.
    entries.unshift(row);
    entries.sort((a, b) => b.id.localeCompare(a.id));
    return row;
  };

  const aboutUser = (id: string) => ({ targetType: 'user', targetId: id, subjectUserId: id });

  /** The counters and the owners of workspaces follow a block or an unblock. */
  const followBlock = (before: MockAdminUser, after: MockAdminUser) => {
    const blocked = after.deactivatedAt !== null;
    if (blocked === (before.deactivatedAt !== null)) return;
    const deactivated = stats.users.deactivated + (blocked ? 1 : -1);
    stats = { ...stats, users: { ...stats.users, deactivated } };
    for (const [at, workspace] of workspaces.entries()) {
      const owners = workspace.owners.map((owner) =>
        owner.id === after.id ? { ...owner, deactivatedAt: after.deactivatedAt } : owner,
      );
      workspaces[at] = { ...workspace, owners };
    }
  };

  /** A ban, an unban or a sign-out: the refusals they share, then `change`. */
  const userAction = async (
    request: Request,
    userId: string,
    change: (user: MockAdminUser, reason: string) => { user: MockAdminUser; answer?: object },
  ) => {
    const denied = guarded(request);
    if (denied) return denied;
    const parsed = AdminUserActionRequestSchema.safeParse(await request.json());
    if (!parsed.success) return validationFailed(parsed.error.issues);
    const index = users.findIndex((item) => item.id === userId);
    const user = users[index];
    if (!user) return httpError(404, 'admin.user_not_found', 'There is no such user');
    if (user.platformRole !== null) {
      return httpError(403, 'admin.user_protected', 'A platform admin cannot be banned');
    }
    const changed = change(user, parsed.data.reason);
    users[index] = changed.user;
    followBlock(user, changed.user);
    return HttpResponse.json(changed.answer ?? changed.user);
  };

  /** The filters the journal page and the export share; a bare `targetId` filters nothing. */
  const filteredEntries = (query: {
    actor?: string;
    actorKind?: 'USER' | 'CLI' | 'SYSTEM';
    action?: string;
    targetType?: string;
    targetId?: string;
    from?: string;
    to?: string;
  }): AuditLogEntry[] => {
    let page = entries;
    const { actor, actorKind, action, targetType, targetId, from, to } = query;
    if (actor !== undefined) page = page.filter((e) => e.actorUserId === actor);
    if (actorKind !== undefined) page = page.filter((e) => e.actorKind === actorKind);
    if (action !== undefined) {
      page = page.filter((e) =>
        action.endsWith('.*') ? e.action.startsWith(action.slice(0, -1)) : e.action === action,
      );
    }
    if (targetType !== undefined) {
      page = page.filter((e) => e.targetType === targetType);
      if (targetId !== undefined) page = page.filter((e) => e.targetId === targetId);
    }
    // Instants, not strings: the contract allows any offset (`+01:00`), like the api's Date.
    if (from !== undefined) {
      const start = Date.parse(from);
      page = page.filter((e) => Date.parse(e.createdAt) >= start);
    }
    if (to !== undefined) {
      const end = Date.parse(to);
      page = page.filter((e) => Date.parse(e.createdAt) < end);
    }
    return page;
  };

  const writable = (
    key: string,
    removes = false,
  ): MockSetting | ReturnType<typeof HttpResponse.json> => {
    const setting = settings.find((item) => item.key === key);
    if (!setting) return httpError(404, 'settings.unknown_key', 'Unknown setting');
    if (setting.storage === 'ENV')
      return httpError(409, 'settings.env_only', 'Set only in the environment');
    if (setting.lockedByEnv)
      return httpError(409, 'settings.locked_by_env', 'Locked by the environment');
    // As in the api: a value is refused, removing a stored one is not.
    if (setting.notApplied && !removes)
      return httpError(409, 'settings.not_applied', 'Nothing reads this setting yet');
    return setting;
  };

  const commit = (
    setting: MockSetting,
    next: SettingState,
    action: 'settings.update' | 'settings.restore',
    reason: string | undefined,
    meta?: Record<string, unknown>,
  ) => {
    const before = stateOf(setting);
    if (next.overridden) {
      setting.value = next.value;
      setting.override = {
        value: next.value,
        version: (setting.override?.version ?? 0) + 1,
        updatedAt: new Date().toISOString(),
      };
    } else {
      // The override is gone: the key resolves to its default (or env) again.
      setting.value = setting.defaultValue;
      setting.override = null;
    }
    record(action, {
      targetType: 'setting',
      targetId: setting.key,
      before,
      after: next,
      reason: reason ?? null,
      meta: meta ?? null,
    });
    return HttpResponse.json(viewOf(setting));
  };

  return [
    http.get('*/api/admin/mode', ({ request }) => {
      const denied = hidden(request);
      return denied ?? HttpResponse.json(modeResponse());
    }),
    http.post('*/api/admin/mode', async ({ request }) => {
      const denied = hidden(request);
      if (denied) return denied;
      const parsed = AdminModeEnterRequestSchema.safeParse(await request.json(), {
        reportInput: true,
      });
      if (!parsed.success) return validationFailed(parsed.error.issues);
      if (parsed.data.code === MOCK_ADMIN_RATE_LIMITED_CODE) {
        return HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_two_factor_attempts',
            message: 'Too many authentication code attempts',
            error: 'Too Many Requests',
            retryAfterSeconds: 60,
          },
          { status: 429, headers: { 'Retry-After': '60' } },
        );
      }
      if (parsed.data.code !== MOCK_ADMIN_CODE) {
        record('admin_mode.enter_failed', { targetType: 'session', targetId: MOCK_SESSION_ID });
        return httpError(403, 'auth.two_factor_invalid', 'Invalid authentication code');
      }
      modeUntil = new Date(Date.now() + ttlMs);
      record('admin_mode.enter', {
        targetType: 'session',
        targetId: MOCK_SESSION_ID,
        after: { adminModeUntil: modeUntil.toISOString() },
      });
      return HttpResponse.json(modeResponse());
    }),
    http.delete('*/api/admin/mode', ({ request }) => {
      const denied = hidden(request);
      if (denied) return denied;
      const wasOpen = modeUntil !== null && modeUntil.getTime() > Date.now();
      const cleared = modeUntil;
      modeUntil = null;
      if (wasOpen && cleared) {
        record('admin_mode.exit', {
          targetType: 'session',
          targetId: MOCK_SESSION_ID,
          before: { adminModeUntil: cleared.toISOString() },
          after: { adminModeUntil: null },
        });
      }
      return HttpResponse.json(modeResponse());
    }),

    http.get('*/api/admin/settings', ({ request }) => {
      const denied = guarded(request);
      return denied ?? HttpResponse.json({ settings: settings.map(viewOf) });
    }),
    http.put('*/api/admin/settings/:key', async ({ request, params }) => {
      const denied = guarded(request);
      if (denied) return denied;
      const target = writable(String(params.key));
      if (target instanceof HttpResponse) return target;
      const parsed = UpdateSystemSettingRequestSchema.safeParse(await request.json(), {
        reportInput: true,
      });
      if (!parsed.success) return validationFailed(parsed.error.issues);
      if (target.requiresReason && !parsed.data.reason) {
        return httpError(400, 'settings.reason_required', 'A reason is required for this key');
      }
      if (target.check && !target.check(parsed.data.value)) {
        return httpError(400, 'settings.invalid_value', 'The value does not fit this setting');
      }
      return commit(
        target,
        { overridden: true, value: parsed.data.value },
        'settings.update',
        parsed.data.reason,
      );
    }),
    http.post('*/api/admin/settings/restore', async ({ request }) => {
      const denied = guarded(request);
      if (denied) return denied;
      const parsed = RestoreSystemSettingRequestSchema.safeParse(await request.json(), {
        reportInput: true,
      });
      if (!parsed.success) return validationFailed(parsed.error.issues);
      const entry = entries.find((item) => item.id === parsed.data.auditId);
      const before = entry?.before;
      const state =
        before !== null && typeof before === 'object' && 'overridden' in before
          ? (before as { overridden: boolean; value?: unknown })
          : null;
      if (
        !entry ||
        !state ||
        entry.targetType !== 'setting' ||
        entry.targetId === null ||
        !['settings.update', 'settings.restore'].includes(entry.action)
      ) {
        return httpError(409, 'settings.not_restorable', 'Not a restorable settings record');
      }
      const target = writable(entry.targetId, !state.overridden);
      if (target instanceof HttpResponse) return target;
      if (target.requiresReason && !parsed.data.reason) {
        return httpError(400, 'settings.reason_required', 'A reason is required for this key');
      }
      const next: SettingState = state.overridden
        ? { overridden: true, value: state.value }
        : { overridden: false };
      if (next.overridden && target.check && !target.check(next.value)) {
        return httpError(400, 'settings.invalid_value', 'The value does not fit this setting');
      }
      return commit(target, next, 'settings.restore', parsed.data.reason, {
        fromAuditId: parsed.data.auditId,
      });
    }),

    http.get('*/api/admin/audit', ({ request }) => {
      const denied = guarded(request);
      if (denied) return denied;
      const url = new URL(request.url);
      const raw = Object.fromEntries(url.searchParams.entries());
      const parsed = AuditLogQuerySchema.safeParse(raw);
      if (!parsed.success) return validationFailed(parsed.error.issues);
      const { before, limit: size } = parsed.data;
      const page = filteredEntries(parsed.data);
      // uuidv7 ids sort like the rows did: `before` is the api's `id < before` on the desc list.
      const older = before === undefined ? page : page.filter((e) => e.id < before);
      const slice = older.slice(0, size);
      return HttpResponse.json({
        entries: slice,
        nextCursor: older.length > size ? (slice.at(-1)?.id ?? null) : null,
      });
    }),

    http.get('*/api/admin/stats', ({ request }) => guarded(request) ?? HttpResponse.json(stats)),
    http.get('*/api/admin/users', ({ request }) => {
      const denied = guarded(request);
      if (denied) return denied;
      const parsed = AdminUsersQuerySchema.safeParse(
        Object.fromEntries(new URL(request.url).searchParams),
      );
      if (!parsed.success) return validationFailed(parsed.error.issues);
      const { q, status, emailVerified, twoFactor, sort, offset, limit } = parsed.data;
      const matched = users.filter(
        (user) =>
          (q === undefined || contains(user.name, q) || contains(user.email, q)) &&
          (status === undefined || (status === 'deactivated') === (user.deactivatedAt !== null)) &&
          (emailVerified === undefined || user.emailVerified === emailVerified) &&
          (twoFactor === undefined || user.twoFactorEnabled === twoFactor),
      );
      matched.sort((a, b) => {
        if (sort === 'name') return byName(a, b);
        // Never active last, as the api orders it.
        if (sort === 'lastActive') {
          return (
            (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? '') || b.id.localeCompare(a.id)
          );
        }
        return b.id.localeCompare(a.id);
      });
      const page = matched.slice(offset, offset + limit);
      record('admin.user.list', {
        meta: {
          userIds: page.map((user) => user.id),
          searched: q !== undefined,
          filters: { status, emailVerified, twoFactor },
          sort,
          offset,
          limit,
        },
      });
      return HttpResponse.json({
        // The list's schema drops the card's extra fields.
        items: page.map((user) => AdminUserSchema.parse(user)),
        total: matched.length,
      });
    }),
    http.get('*/api/admin/users/:userId', ({ request, params }) => {
      const denied = guarded(request);
      if (denied) return denied;
      const user = users.find((item) => item.id === params.userId);
      if (!user) return httpError(404, 'admin.user_not_found', 'There is no such user');
      record('admin.user.view', { targetType: 'user', targetId: user.id, subjectUserId: user.id });
      return HttpResponse.json(user);
    }),
    http.post('*/api/admin/users/:userId/ban', ({ request, params }) =>
      userAction(request, String(params.userId), (user, reason) => {
        if (user.deactivatedAt !== null) return { user };
        record('admin.user.ban', { ...aboutUser(user.id), reason });
        const banned = {
          ...user,
          deactivatedAt: new Date().toISOString(),
          deactivationReason: reason,
          sessions: [],
        };
        return { user: banned };
      }),
    ),
    http.post('*/api/admin/users/:userId/unban', ({ request, params }) =>
      userAction(request, String(params.userId), (user, reason) => {
        if (user.deactivatedAt === null) return { user };
        record('admin.user.unban', { ...aboutUser(user.id), reason });
        return { user: { ...user, deactivatedAt: null, deactivationReason: null } };
      }),
    ),
    http.post('*/api/admin/users/:userId/sign-out', ({ request, params }) =>
      userAction(request, String(params.userId), (user, reason) => {
        record('admin.user.sign_out', { ...aboutUser(user.id), reason });
        return {
          user: { ...user, sessions: [] },
          answer: { revokedCount: user.sessions.length },
        };
      }),
    ),
    http.get('*/api/admin/workspaces', ({ request }) => {
      const denied = guarded(request);
      if (denied) return denied;
      const parsed = AdminWorkspacesQuerySchema.safeParse(
        Object.fromEntries(new URL(request.url).searchParams),
      );
      if (!parsed.success) return validationFailed(parsed.error.issues);
      const { q, createdFrom, createdTo, sort, cursor, limit } = parsed.data;
      const from = cursor === undefined ? undefined : decodeCursor(cursor, sort);
      if (from === null) {
        return validationFailed([
          { code: 'custom', path: ['cursor'], message: 'Not a cursor', input: cursor },
        ]);
      }
      const matched = [...workspaces]
        .sort((a, b) => comparePositions(positionOf(a, sort), positionOf(b, sort)))
        .filter(
          (item) =>
            (from === undefined || comparePositions(positionOf(item, sort), from) > 0) &&
            (q === undefined || contains(item.name, q) || contains(item.slug, q)) &&
            (createdFrom === undefined || Date.parse(item.createdAt) >= Date.parse(createdFrom)) &&
            (createdTo === undefined || Date.parse(item.createdAt) < Date.parse(createdTo)),
        );
      const items = matched.slice(0, limit);
      const last = matched.length > limit ? items.at(-1) : undefined;
      record('admin.workspace.list', {
        meta: {
          workspaceIds: items.map((item) => item.id),
          searched: q !== undefined,
          filters: { createdFrom, createdTo },
          sort,
          cursor: from?.id,
          limit,
        },
      });
      return HttpResponse.json({
        items: items.map((item) => AdminWorkspaceSchema.parse(item)),
        nextCursor: last ? encodeCursor(positionOf(last, sort)) : null,
      });
    }),
    http.get('*/api/admin/workspaces/:workspaceId', ({ request, params }) => {
      const denied = guarded(request);
      if (denied) return denied;
      const workspace = workspaces.find((item) => item.id === params.workspaceId);
      if (!workspace) {
        return httpError(404, 'admin.workspace_not_found', 'There is no such workspace');
      }
      record('admin.workspace.view', {
        targetType: 'workspace',
        targetId: workspace.id,
        meta: { ownerIds: workspace.owners.map((owner) => owner.id) },
      });
      return HttpResponse.json(workspace);
    }),

    http.post('*/api/admin/audit/export', async ({ request }) => {
      const denied = guarded(request);
      if (denied) return denied;
      const parsed = AuditLogExportRequestSchema.safeParse(await request.json());
      if (!parsed.success) return validationFailed(parsed.error.issues);
      const rows = filteredEntries(parsed.data).slice(0, AUDIT_LOG_EXPORT_LIMIT);
      const filters: Record<string, string> = {};
      for (const key of [
        'actor',
        'actorKind',
        'action',
        'targetType',
        'targetId',
        'from',
        'to',
      ] as const) {
        if (parsed.data[key] !== undefined) filters[key] = parsed.data[key];
      }
      record('audit.export', { meta: { filters, count: rows.length } });
      const date = new Date().toISOString().slice(0, 10);
      return HttpResponse.json({
        csv: auditCsv(rows),
        filename: `audit-${date}.csv`,
      });
    }),
  ];
}

const AUDIT_CSV_COLUMNS = [
  'id',
  'created_at',
  'actor_kind',
  'actor_user_id',
  'subject_user_id',
  'impersonation_id',
  'session_id',
  'action',
  'target_type',
  'target_id',
  'reason',
  'request_id',
  'ip',
  'user_agent',
  'before',
  'after',
  'meta',
] as const;

function auditCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return `"${text.replaceAll('"', '""')}"`;
}

/** The same columns the api's export writes (apps/api audit-log.service.ts). */
function auditCsv(rows: readonly AuditLogEntry[]): string {
  const lines = [
    AUDIT_CSV_COLUMNS.map(auditCsvCell).join(','),
    ...rows.map((row) =>
      [
        row.id,
        row.createdAt,
        row.actorKind,
        row.actorUserId,
        row.subjectUserId,
        row.impersonationId,
        row.sessionId,
        row.action,
        row.targetType,
        row.targetId,
        row.reason,
        row.requestId,
        row.ip,
        row.userAgent,
        row.before,
        row.after,
        row.meta,
      ]
        .map(auditCsvCell)
        .join(','),
    ),
  ];
  return `${lines.join('\r\n')}\r\n`;
}
