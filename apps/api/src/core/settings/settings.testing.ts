import { Global, Module } from '@nestjs/common';
import type { Env } from '../config/env.js';
import type { SettingKey, SettingValue } from './settings.registry.js';
import { type ResolvedSetting, resolveSetting } from './settings.resolve.js';
import { SettingsService } from './settings.service.js';

type SettingValues = Partial<{ [K in SettingKey]: SettingValue<K> }>;

/** The env the registry defaults read, at its schema defaults. */
const DEFAULT_ENV = {
  FILE_MAX_SIZE_MB_CEILING: 100,
  IMPERSONATION_ENABLED: false,
} as Env;

/**
 * A SettingsService for unit and e2e tests that build a module without the database: registry
 * defaults, with `values` on top as if an admin had stored them. Not a mock of the reload logic;
 * SettingsService itself is covered by its own specs and the integration stand.
 */
export function settingsStub(values: SettingValues = {}, env: Env = DEFAULT_ENV): SettingsService {
  const describe = (key: SettingKey): ResolvedSetting =>
    Object.hasOwn(values, key)
      ? { value: values[key], source: 'db', lockedByEnv: false, isSet: true, override: null }
      : resolveSetting(key, env, {}, undefined);
  const stub = {
    loaded: true,
    ensureFresh: () => Promise.resolve(true),
    isFresh: () => true,
    get: <K extends SettingKey>(key: K) => describe(key).value as SettingValue<K>,
    describe,
    onChange: () => () => undefined,
    reload: () => Promise.resolve(),
  };
  return stub as unknown as SettingsService;
}

/** Provides `settingsStub()` globally, for tests that import a feature module on its own. */
@Global()
@Module({
  providers: [{ provide: SettingsService, useFactory: () => settingsStub() }],
  exports: [SettingsService],
})
export class SettingsTestingModule {}
