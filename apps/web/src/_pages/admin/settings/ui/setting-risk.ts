import type { AdminSettings200SettingsItem as SystemSetting } from '@/shared/api';

/**
 * requiresReason and destructiveness are separate requirements (UL-546): a reason is
 * written to the journal for every requiresReason key, but the consequence warning —
 * and the danger-styled Apply — is only for changes that actually hurt: switching a
 * feature off, turning maintenance/impersonation on, tightening retention, bumping
 * the terms version. The opposite direction of the same key is a reason-only change.
 */

/** Retention going down — or appearing where there was none — permanently deletes data. */
const retentionTightened = (next: unknown, prev: unknown): boolean =>
  typeof next === 'number' &&
  (prev === null || prev === undefined || (typeof prev === 'number' && next < prev));

/** Per-key rules: is this concrete transition destructive? Unknown keys get no warning. */
const DESTRUCTIVE: Record<string, (next: unknown, prev: unknown) => boolean> = {
  'ai.enabled': (next) => next === false,
  'ai.byok_enabled': (next) => next === false,
  'maintenance.enabled': (next) => next === true,
  'impersonation.enabled': (next) => next === true,
  'legal.tos_version': () => true,
  'retention.message_days': retentionTightened,
  'retention.file_days': retentionTightened,
  'retention.keep_pinned': (next) => next === false,
};

/**
 * The i18n key of the consequence warning for this exact change (under
 * `admin.settings.warnings`), or null when the change needs a reason but no warning.
 */
export function destructionWarning(
  setting: SystemSetting,
  nextValue: unknown,
): `warnings.${string}` | null {
  const rule = DESTRUCTIVE[setting.key];
  return rule?.(nextValue, setting.value) ? `warnings.${setting.key}` : null;
}
