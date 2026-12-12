import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import {
  type DbDefinition,
  definitionOf,
  envNameOf,
  SETTINGS,
  type SettingKey,
} from './settings.registry.js';

/** One database override, as read from `system_settings`. */
export interface SettingOverride {
  value: unknown;
  version: number;
  updatedAt: Date;
  updatedBy: string | null;
}

export interface ResolvedSetting {
  value: unknown;
  source: 'env' | 'db' | 'default';
  lockedByEnv: boolean;
  /**
   * Whether something sets the key (UL-588): for an ENV key, its variable has non-blank text; for a
   * database key, an env lock or a stored override supplies the value. A schema or registry default
   * is not "set".
   */
  isSet: boolean;
  /** The override row, when one exists (also when env hides it). */
  override: SettingOverride | null;
}

/** The raw process environment, where `SETTING_*` and other lock variables are read. */
export type RawEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * The variable's text, or undefined when it is unset, empty or blank: compose passes an unset
 * `${VAR:-}` as '', and whitespace alone sets nothing either.
 */
function envText(raw: RawEnvironment, name: string): string | undefined {
  const value = raw[name];
  return value === undefined || value.trim() === '' ? undefined : value;
}

/**
 * The validated env (ConfigService) as an `Env` object, read lazily: registry defaults and checks
 * take one, and a test that overrides ConfigService changes it.
 */
export function envView(config: ConfigService<Env, true>): Env {
  return new Proxy({} as Env, {
    get: (_target, name) => {
      if (typeof name !== 'string') return undefined;
      const value: unknown = config.get(name as keyof Env, { infer: true });
      return value;
    },
  });
}

/**
 * The value an env variable gives a database key: the raw text when the schema takes a string,
 * otherwise JSON (`true`, `20`, `["a.com"]`). Throws, naming the variable, when it does not fit.
 */
export function envValueOf(definition: DbDefinition, name: string, raw: string, env: Env): unknown {
  const asText = definition.schema.safeParse(raw);
  if (asText.success) return asText.data;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${name}: not a valid value for its setting (expected JSON or text)`);
  }
  const result = definition.schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`${name}: ${result.error.issues[0]?.message ?? 'invalid value'}`);
  }
  const problem = definition.check?.(result.data, env);
  if (problem) throw new Error(`${name}: ${problem}`);
  return result.data;
}

/**
 * ADR-0007 §5: env → database → default. An env value locks a database key; a stored override
 * that no longer fits its schema (a narrowed schema, a lowered ceiling) is ignored, not trusted.
 */
export function resolveSetting(
  key: SettingKey,
  env: Env,
  raw: RawEnvironment,
  override: SettingOverride | undefined,
): ResolvedSetting {
  const definition = definitionOf(key);
  if (definition.storage === 'ENV') {
    const value =
      env[definition.env] ?? (definition.legacyEnv ? env[definition.legacyEnv] : undefined) ?? null;
    // The deprecated spelling sets the key too while it is the one in use (UL-482).
    const isSet =
      envText(raw, definition.env) !== undefined ||
      (definition.legacyEnv !== undefined && envText(raw, definition.legacyEnv) !== undefined);
    return { value, source: 'env', lockedByEnv: true, isSet, override: null };
  }
  const name = envNameOf(key);
  const text = envText(raw, name);
  if (text !== undefined) {
    return {
      value: envValueOf(definition, name, text, env),
      source: 'env',
      lockedByEnv: true,
      isSet: true,
      override: override ?? null,
    };
  }
  if (override) {
    const stored = definition.schema.safeParse(override.value);
    if (stored.success && !definition.check?.(stored.data, env)) {
      return { value: stored.data, source: 'db', lockedByEnv: false, isSet: true, override };
    }
  }
  return {
    value: definition.default(env),
    source: 'default',
    lockedByEnv: false,
    isSet: false,
    override: override ?? null,
  };
}

/** Checks every env lock once at startup, so a bad `SETTING_*` fails the boot, not a request. */
export function assertEnvLocks(env: Env, raw: RawEnvironment): void {
  for (const key of Object.keys(SETTINGS) as SettingKey[]) {
    resolveSetting(key, env, raw, undefined);
  }
}
