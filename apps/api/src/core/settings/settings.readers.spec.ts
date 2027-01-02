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
 * service (`get` / `describe` / `has` / `registerHook`) with the key as a string literal in the
 * call: a key kept in a constant is not found. A reader of an ENV key is a production file that
 * names its variable. Comments and `*.testing.ts` helpers do not count. The settings machinery
 * itself (this directory minus its consumers, the admin's exposure of the registry, the env
 * declarations) is excluded: reading a value to show it in the admin is not applying it.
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
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.testing.ts')
    ) {
      out.push(path);
    }
  }
  return out;
}

/** Strings are matched first and kept, so `//` in a URL or `/*` in a MIME type is no comment. */
function withoutComments(text: string): string {
  return text.replace(
    /('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|\/\/.*|\/\*[\s\S]*?\*\//g,
    (_match, literal: string | undefined) => literal ?? ' ',
  );
}

const sources = productionSources(SRC)
  .map((path) => ({ path, rel: relative(SRC, path) }))
  .filter(
    ({ rel }) =>
      !EXCLUDED.has(rel) && !EXCLUDED_DIRS.some((dir) => rel.startsWith(dir + sep) || rel === dir),
  )
  .map(({ path, rel }) => ({ rel, text: withoutComments(readFileSync(path, 'utf8')) }));

// The method call shape covers every read: `registerHook` is called on the writer's instance, and
// `keys.has(` is the onChange listener's set. The key may stand on the line after the bracket.
function databaseRead(key: string): RegExp {
  const literal = key.replaceAll('.', '\\.');
  return new RegExp(`\\.(get|describe|has|registerHook)\\(\\s*(['"])${literal}\\2`);
}

function envRead(variable: string): RegExp {
  return new RegExp(`\\b${variable}\\b`);
}

/**
 * ENV keys whose variable works only through another setting's `default` and `check` in the
 * registry (which is not scanned): they are applied where that setting is read.
 */
const APPLIED_THROUGH: Partial<Record<SettingKey, SettingKey>> = {
  'security.impersonation_allowed': 'impersonation.enabled',
};

function readersOf(key: SettingKey): string[] {
  const through = APPLIED_THROUGH[key];
  if (through) return readersOf(through);
  const definition = definitionOf(key);
  const pattern = definition.storage === 'ENV' ? envRead(definition.env) : databaseRead(key);
  return sources.filter(({ text }) => pattern.test(text)).map(({ rel }) => rel);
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
        `${key} is read by nothing and is not marked: add notApplied to its registry entry, or remove the key. If it is read, write the key as a string literal in the call, like settings.get('${key}'): a key in a constant is not found`,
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

  it.each([
    ['a call on one line', "settings.get('a.b_c')", true],
    ['the key on the next line', "settings.get(\n  'a.b_c',\n)", true],
    ['double quotes', 'writer.registerHook("a.b_c", hook)', true],
    ['code after a string with slashes', "const u = 'https://x'; settings.get('a.b_c');", true],
    [
      'code after a string with a comment mark',
      "const m = 'image/*';\nsettings.get('a.b_c');",
      true,
    ],
    ['a line comment', "// settings.get('a.b_c')", false],
    ['a block comment', "/**\n * settings.get('a.b_c')\n */", false],
    ['a comment after code', "run(); // settings.get('a.b_c')", false],
    ['another key', "settings.get('a.b_c_d')", false],
    ['a key in a constant', "const KEY = 'a.b_c'; settings.get(KEY)", false],
  ])('finds a database read in %s: %j is %s', (_name, text, read) => {
    expect(databaseRead('a.b_c').test(withoutComments(text))).toBe(read);
  });

  it('does not take an env variable named in a comment for a read', () => {
    const read = (text: string) => envRead('SOME_URL').test(withoutComments(text));
    expect(read("config.get('SOME_URL')")).toBe(true);
    expect(read('run(); // SOME_URL comes later')).toBe(false);
  });

  it('leaves test helpers out', () => {
    expect(sources.filter(({ rel }) => rel.endsWith('.testing.ts'))).toEqual([]);
  });

  it('scans a meaningful share of the api sources', () => {
    expect(sources.length).toBeGreaterThan(200);
  });
});
