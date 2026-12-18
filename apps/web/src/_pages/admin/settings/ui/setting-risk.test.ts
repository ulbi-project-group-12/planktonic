import { describe, expect, it } from 'vitest';
import type { AdminSettings200SettingsItem as SystemSetting } from '@/shared/api';
import { destructionWarning } from './setting-risk';

const setting = (key: string, value: unknown): SystemSetting => ({ key, value }) as SystemSetting;

describe('destructionWarning', () => {
  it.each([
    // Destructive transitions.
    ['ai.enabled', false, true, 'warnings.ai.enabled'],
    ['ai.byok_enabled', false, true, 'warnings.ai.byok_enabled'],
    ['maintenance.enabled', true, false, 'warnings.maintenance.enabled'],
    ['impersonation.enabled', true, false, 'warnings.impersonation.enabled'],
    ['legal.tos_version', 'v2', 'v1', 'warnings.legal.tos_version'],
    ['retention.message_days', 30, null, 'warnings.retention.message_days'],
    ['retention.message_days', 30, 90, 'warnings.retention.message_days'],
    ['retention.file_days', 60, 180, 'warnings.retention.file_days'],
    ['retention.keep_pinned', false, true, 'warnings.retention.keep_pinned'],
  ])('flags %s %j → destructive', (key, next, prev, expected) => {
    expect(destructionWarning(setting(key, prev), next)).toBe(expected);
  });

  it.each([
    // Same keys, safe direction — reason only, no consequence warning.
    ['ai.enabled', true, false],
    ['maintenance.enabled', false, true],
    ['impersonation.enabled', false, true],
    ['retention.message_days', 365, 90],
    ['retention.message_days', null, 90],
    ['retention.keep_pinned', true, false],
    // A key that is not in the rules at all.
    ['announcement.text', 'hello', null],
  ])('does not flag %s → %j', (key, next, prev) => {
    expect(destructionWarning(setting(key, prev), next)).toBeNull();
  });
});
