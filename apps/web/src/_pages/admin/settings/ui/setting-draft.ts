import type { AdminSettings200SettingsItem as SystemSetting } from '@/shared/api';

/**
 * The contract carries the value but not its zod schema (UL-546), so the editor kind is
 * inferred: `typeof value` for scalars, per-key maps where the type is ambiguous
 * (a null value cannot say whether it was a string or a number).
 */
export type SettingDraft =
  | { kind: 'boolean'; value: boolean }
  | { kind: 'enum'; value: string }
  | { kind: 'number'; text: string }
  | { kind: 'nullable-number'; unset: boolean; text: string }
  | { kind: 'string'; text: string }
  | { kind: 'nullable-string'; unset: boolean; text: string }
  | { kind: 'string-list'; text: string }
  | { kind: 'bool-map'; fields: Record<string, boolean> }
  | { kind: 'json'; text: string };

export type SettingDraftKind = SettingDraft['kind'];

/** Enum values are part of the api registry's zod schemas; the response does not carry them. */
const ENUM_OPTIONS: Record<string, readonly string[]> = {
  'access.registration_mode': ['open', 'invite_only', 'closed'],
  'access.workspace_creation': ['everyone', 'nobody'],
  'mail.transport': ['resend', 'smtp', 'log', 'disabled'],
};

/** Nullable ints of the registry — a null `value` cannot be told from a nullable string. */
const NULLABLE_NUMBERS = new Set([
  'access.user_cap',
  'files.default_quota_mb',
  'retention.message_days',
  'retention.file_days',
  'session.idle_timeout_minutes',
]);

/** Nullable strings of the registry: the editor offers an "unset" toggle even when a value is present. */
const NULLABLE_STRINGS = new Set([
  'mail.reply_to',
  'mail.support_address',
  'maintenance.banner',
  'announcement.text',
  'links.terms',
  'links.privacy',
  'links.help',
  'links.security_contact',
  'legal.tos_version',
  'observability.grafana_url',
  'observability.glitchtip_url',
]);

/** Records with free key names (`features.flags`): checkboxes cannot add a key, JSON can. */
const OPEN_RECORDS = new Set(['features.flags']);

const isBoolMap = (value: unknown): value is Record<string, boolean> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length > 0 &&
  Object.values(value).every((item) => typeof item === 'boolean');

export const enumOptionsFor = (setting: SystemSetting): readonly string[] | undefined =>
  ENUM_OPTIONS[setting.key];

export function kindFor(setting: SystemSetting): SettingDraftKind {
  const { value } = setting;
  if (typeof value === 'boolean') return 'boolean';
  if (ENUM_OPTIONS[setting.key]) return 'enum';
  if (typeof value === 'number') {
    return NULLABLE_NUMBERS.has(setting.key) ? 'nullable-number' : 'number';
  }
  if (typeof value === 'string') {
    return NULLABLE_STRINGS.has(setting.key) ? 'nullable-string' : 'string';
  }
  if (Array.isArray(value)) {
    return value.every((item) => typeof item === 'string') ? 'string-list' : 'json';
  }
  if (isBoolMap(value) && !OPEN_RECORDS.has(setting.key)) return 'bool-map';
  if (value === null) {
    if (NULLABLE_NUMBERS.has(setting.key) || typeof setting.defaultValue === 'number') {
      return 'nullable-number';
    }
    return 'nullable-string';
  }
  return 'json';
}

const parseIntText = (text: string): number | null => {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) ? parsed : null;
};

export function draftFor(setting: SystemSetting): SettingDraft {
  switch (kindFor(setting)) {
    case 'boolean':
      return { kind: 'boolean', value: setting.value as boolean };
    case 'enum':
      return { kind: 'enum', value: setting.value as string };
    case 'number':
      return { kind: 'number', text: (setting.value as number).toString() };
    case 'nullable-number':
      return setting.value === null
        ? { kind: 'nullable-number', unset: true, text: '' }
        : {
            kind: 'nullable-number',
            unset: false,
            text: (setting.value as number).toString(),
          };
    case 'string':
      return { kind: 'string', text: setting.value as string };
    case 'nullable-string':
      return setting.value === null
        ? { kind: 'nullable-string', unset: true, text: '' }
        : { kind: 'nullable-string', unset: false, text: setting.value as string };
    case 'string-list':
      return { kind: 'string-list', text: (setting.value as string[]).join('\n') };
    case 'bool-map':
      return { kind: 'bool-map', fields: { ...(setting.value as Record<string, boolean>) } };
    case 'json':
      return { kind: 'json', text: JSON.stringify(setting.value, null, 2) };
  }
}

export type DraftResult = { ok: true; value: unknown } | { ok: false; error: 'number' | 'json' };

/** Parses a draft into the value for `PUT /settings/:key`; fails on unparsable input. */
export function draftToValue(draft: SettingDraft): DraftResult {
  switch (draft.kind) {
    case 'boolean':
      return { ok: true, value: draft.value };
    case 'enum':
      return { ok: true, value: draft.value };
    case 'number': {
      const parsed = parseIntText(draft.text);
      return parsed === null ? { ok: false, error: 'number' } : { ok: true, value: parsed };
    }
    case 'nullable-number': {
      if (draft.unset) return { ok: true, value: null };
      const parsed = parseIntText(draft.text);
      return parsed === null ? { ok: false, error: 'number' } : { ok: true, value: parsed };
    }
    case 'string':
      return { ok: true, value: draft.text };
    case 'nullable-string':
      return { ok: true, value: draft.unset ? null : draft.text };
    case 'string-list':
      return {
        ok: true,
        value: draft.text
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== ''),
      };
    case 'bool-map':
      return { ok: true, value: draft.fields };
    case 'json':
      try {
        return { ok: true, value: JSON.parse(draft.text) };
      } catch {
        return { ok: false, error: 'json' };
      }
  }
}

/** Whether the draft differs from the saved value — drives the Save button. */
export function draftChanged(draft: SettingDraft, setting: SystemSetting): boolean {
  const parsed = draftToValue(draft);
  if (!parsed.ok) return true;
  return JSON.stringify(parsed.value) !== JSON.stringify(setting.value);
}
