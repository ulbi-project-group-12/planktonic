import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { definitionOf, SETTINGS, type SettingKey } from './settings.registry.js';

/**
 * The guard of the `notApplied` mark (UL-919): every registry key either is read by the api or
 * the worker, or carries `notApplied: true` — never both, never neither. A key nobody reads
 * would otherwise sit in the admin looking like it works, and a stale mark would keep rejecting
 * writes of a key that already does its job. So the first reader of a marked key lands in the
 * same commit as the mark's removal, and a key that loses its last reader gets the mark.
 *
 * A reader of a database key is a production source file that reads it through the settings
 * service (`get` / `describe` / `has` / `registerHook`); a helper module counts, as the key's
 * string must appear wherever the read happens. A reader of an ENV key is a production file
 * that names its variable. The settings machinery itself (this directory minus its consumers,
 * the admin's exposure of the registry, the env declarations) is excluded: reading a value to
 * show it in the admin is not applying it.
 */
const SRC = fileURLToPath(new URL('../../', import.meta.url));

/** Files that handle every key without applying any: the registry, resolution, storage, exposure. */
const EXCLUDED = new Set(
  [
    'core/settings/settings.registry.ts',
    'core/settings/settings.resolve.ts',
    'core/settings/settings.service.ts',
    'core/settings/settings.writer.ts',
    'core/settings/settings.bus.ts',
    'core/settings/settings.module.ts',
    'core/settings/settings.repository.ts',
    'core/settings/settings.testing.ts',
    'modules/admin/admin-settings.controller.ts',
    'modules/admin/admin-settings.service.ts',
    'openapi-export.ts',
  ].map((path) => path.split('/').join(sep)),
);

/** Directories that declare or generate code rather than apply settings. */
const EXCLUDED_DIRS = ['core/config', 'generated'].map((path) => path.split('/').join(sep));

function productionSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      productionSources(path, out);
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.test.ts')
    ) {
      out.push(path);
    }
  }
  return out;
}

const sources = productionSources(SRC)
  .map((path) => ({ path, rel: relative(SRC, path) }))
  .filter(
    ({ rel }) =>
      !EXCLUDED.has(rel) && !EXCLUDED_DIRS.some((dir) => rel.startsWith(dir + sep) || rel === dir),
  )
  .map(({ path, rel }) => ({ rel, text: readFileSync(path, 'utf8') }));

function readsDatabaseKey(key: SettingKey): string[] {
  const needles: string[] = [];
  for (const fn of ['get', 'describe', 'has', 'registerHook']) {
    for (const quote of ["'", '"']) {
      needles.push(`.${fn}(${quote}${key}${quote}`);
    }
  }
  // `registerHook` is called on the writer without a leading `.` only through the instance, so
  // the method call shape covers every read; `keys.has(` is the onChange listener's set.
  return sources
    .filter(({ text }) => needles.some((needle) => text.includes(needle)))
    .map(({ rel }) => rel);
}

function readsEnvKey(variable: string): string[] {
  const pattern = new RegExp(`\\b${variable}\\b`);
  return sources.filter(({ text }) => pattern.test(text)).map(({ rel }) => rel);
}

function readersOf(key: SettingKey): string[] {
  const definition = definitionOf(key);
  return definition.storage === 'ENV' ? readsEnvKey(definition.env) : readsDatabaseKey(key);
}

const keys = Object.keys(SETTINGS) as SettingKey[];

describe('settings readers (UL-919)', () => {
  it.each(keys)('%s either is read or carries the notApplied mark, never both', (key) => {
    const readers = readersOf(key);
    const marked = definitionOf(key).notApplied === true;
    if (marked) {
      expect(
        readers,
        `${key} is marked notApplied but is read by ${readers.join(', ')}: remove the mark in the same change that adds the reader`,
      ).toEqual([]);
    } else {
      expect(
        readers,
        `${key} is read by nothing and is not marked: add notApplied to its registry entry, or remove the key`,
      ).not.toEqual([]);
    }
  });

  it('knows applied keys it pins as read, so the scan itself cannot silently go blind', () => {
    for (const key of [
      'access.invite_ttl_hours',
      'maintenance.enabled',
      'product.name',
      'security.jwt_access_secret',
      'observability.sentry_dsn',
    ] as const) {
      expect(readersOf(key), `${key} must have a reader`).not.toEqual([]);
    }
  });

  it('scans a meaningful share of the api sources', () => {
    expect(sources.length).toBeGreaterThan(200);
  });
});
