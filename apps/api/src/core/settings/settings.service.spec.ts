import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsBus } from './settings.bus.js';
import type { SettingsRepository } from './settings.repository.js';
import type { SettingOverride } from './settings.resolve.js';
import { SETTINGS_MAX_STALENESS_MS, SettingsService } from './settings.service.js';

type Overrides = Map<string, SettingOverride>;

const switchedOff: Overrides = new Map([
  ['ai.enabled', { value: false, version: 1, updatedAt: new Date(0), updatedBy: null }],
]);

/** The service, with its own timer off: here only the caller reloads. */
function setup() {
  const listOverrides = vi.fn<() => Promise<Overrides>>().mockResolvedValue(new Map());
  const settings = new SettingsService(
    { listOverrides } as unknown as SettingsRepository,
    {} as SettingsBus,
    new ConfigService({ FILE_MAX_SIZE_MB_CEILING: 100, IMPERSONATION_ENABLED: false }) as never,
    {},
  );
  return { settings, listOverrides };
}

describe('SettingsService.ensureFresh (UL-387)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('asks the database only for a snapshot older than the limit', async () => {
    const { settings, listOverrides } = setup();
    await settings.reload();

    vi.advanceTimersByTime(SETTINGS_MAX_STALENESS_MS);
    expect(await settings.ensureFresh()).toBe(true);
    expect(listOverrides).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    listOverrides.mockResolvedValue(switchedOff);
    expect(await settings.ensureFresh()).toBe(true);
    expect(settings.get('ai.enabled')).toBe(false);
  });

  it('is false while the reads fail, and the last snapshot is still served', async () => {
    const { settings, listOverrides } = setup();
    listOverrides.mockResolvedValueOnce(switchedOff);
    await settings.reload();
    listOverrides.mockRejectedValue(new Error('no database'));

    vi.advanceTimersByTime(SETTINGS_MAX_STALENESS_MS + 1);
    expect(await settings.ensureFresh()).toBe(false);
    // The other readers of the service see no difference.
    expect(settings.loaded).toBe(true);
    expect(settings.get('ai.enabled')).toBe(false);

    listOverrides.mockResolvedValue(new Map());
    expect(await settings.ensureFresh()).toBe(true);
  });

  it('has an answer without a read', async () => {
    const { settings, listOverrides } = setup();
    expect(settings.isFresh()).toBe(false);
    await settings.reload();
    expect(settings.isFresh()).toBe(true);

    vi.advanceTimersByTime(SETTINGS_MAX_STALENESS_MS + 1);
    expect(settings.isFresh()).toBe(false);
    expect(listOverrides).toHaveBeenCalledTimes(1);
  });

  it('is false before the first read', async () => {
    const { settings, listOverrides } = setup();
    listOverrides.mockRejectedValue(new Error('no database'));

    expect(await settings.ensureFresh()).toBe(false);
  });

  it('counts the age from the start of the read: a later change is not in its answer', async () => {
    const { settings, listOverrides } = setup();
    const { promise, resolve: answer } = Promise.withResolvers<Overrides>();
    listOverrides.mockReturnValueOnce(promise);
    const reading = settings.reload();
    vi.advanceTimersByTime(SETTINGS_MAX_STALENESS_MS + 1);
    answer(new Map());
    await reading;

    listOverrides.mockRejectedValue(new Error('no database'));
    expect(await settings.ensureFresh()).toBe(false);
  });

  it('does not wait for ever for a database that does not answer', async () => {
    const { settings, listOverrides } = setup();
    listOverrides.mockReturnValue(new Promise(() => undefined));

    const fresh = settings.ensureFresh();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await fresh).toBe(false);
  });
});
