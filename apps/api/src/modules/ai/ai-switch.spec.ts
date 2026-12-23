import { describe, expect, it } from 'vitest';
import type { SettingsService } from '../../core/settings/settings.service.js';
import { aiSwitchState } from './ai-switch.js';

const settings = (loaded: boolean, enabled: boolean) =>
  ({ loaded, get: () => enabled }) as unknown as SettingsService;

describe('aiSwitchState (UL-868)', () => {
  it.each([
    [true, true, 'on'],
    [true, false, 'off'],
    // The default answered before the first read says nothing about what the admin stored.
    [false, true, 'unknown'],
    [false, false, 'unknown'],
  ] as const)('loaded=%s enabled=%s is %s', (loaded, enabled, state) => {
    expect(aiSwitchState(settings(loaded, enabled))).toBe(state);
  });
});
