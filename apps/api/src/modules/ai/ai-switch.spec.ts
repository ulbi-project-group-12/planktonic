import { describe, expect, it, vi } from 'vitest';
import type { SettingsService } from '../../core/settings/settings.service.js';
import { aiSwitchNow, aiSwitchState } from './ai-switch.js';

const settings = (fresh: boolean, enabled: boolean) =>
  ({
    ensureFresh: () => Promise.resolve(fresh),
    isFresh: () => fresh,
    get: () => enabled,
  }) as unknown as SettingsService;

describe('the switch of the AI', () => {
  it.each([
    [true, true, 'on'],
    [true, false, 'off'],
    // The default before the first read, or an old snapshot, says nothing about what is stored now.
    [false, true, 'unknown'],
    [false, false, 'unknown'],
  ] as const)('fresh=%s enabled=%s is %s', async (fresh, enabled, state) => {
    expect(await aiSwitchState(settings(fresh, enabled))).toBe(state);
    expect(aiSwitchNow(settings(fresh, enabled))).toBe(state);
  });

  it('is read again before the answer only where the caller can wait', async () => {
    let fresh = false;
    const stub = settings(true, true);
    vi.spyOn(stub, 'isFresh').mockImplementation(() => fresh);
    vi.spyOn(stub, 'ensureFresh').mockImplementation(() => {
      fresh = true;
      return Promise.resolve(true);
    });

    expect(aiSwitchNow(stub)).toBe('unknown');
    expect(await aiSwitchState(stub)).toBe('on');
  });
});
