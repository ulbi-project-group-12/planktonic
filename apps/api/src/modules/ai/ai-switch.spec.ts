import { describe, expect, it } from 'vitest';
import type { SettingsService } from '../../core/settings/settings.service.js';
import { aiSwitchState } from './ai-switch.js';

const settings = (fresh: boolean, enabled: boolean) =>
  ({ ensureFresh: () => Promise.resolve(fresh), get: () => enabled }) as unknown as SettingsService;

describe('aiSwitchState', () => {
  it.each([
    [true, true, 'on'],
    [true, false, 'off'],
    // The default before the first read, or an old snapshot, says nothing about what is stored now.
    [false, true, 'unknown'],
    [false, false, 'unknown'],
  ] as const)('fresh=%s enabled=%s is %s', async (fresh, enabled, state) => {
    expect(await aiSwitchState(settings(fresh, enabled))).toBe(state);
  });
});
