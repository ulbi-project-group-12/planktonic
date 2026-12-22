import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LOCALES, NAMESPACES } from '../config';
import { messages } from './index';

interface Tree {
  [key: string]: string | Tree;
}

/** `{ a: { b: 'x' } }` → `{ 'a.b': 'x' }`. */
function flatten(tree: Tree, prefix = ''): Record<string, string> {
  return Object.entries(tree).reduce<Record<string, string>>((flat, [key, value]) => {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    return typeof value === 'string'
      ? { ...flat, [path]: value }
      : { ...flat, ...flatten(value, path) };
  }, {});
}

/** The ICU argument names a message uses: `{product}`, `{count, plural, …}` → product, count. */
function argumentsOf(message: string): string[] {
  return [...message.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)].map((match) => match[1] ?? '').sort();
}

const messagesDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../messages');
const catalogDir = (locale: string) => join(messagesDir, locale);

describe('message catalogs', () => {
  it('has every Russian plural form in the texts of the AI panel', () => {
    const plurals = Object.entries(flatten(messages.ru.ai)).filter(([, message]) =>
      message.includes(', plural,'),
    );
    expect(plurals.length).toBeGreaterThan(0);
    for (const [key, message] of plurals) {
      for (const form of ['one', 'few', 'many', 'other']) {
        expect(message, `ai.${key}`).toMatch(new RegExp(`\\b${form} \\{`));
      }
    }
  });

  it.each(LOCALES)('%s has exactly one file per namespace', (locale) => {
    const files = readdirSync(catalogDir(locale))
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.replace(/\.json$/, ''))
      .sort();
    expect(files).toEqual([...NAMESPACES].sort());
  });

  it.each(NAMESPACES)('%s: en and ru have the same keys', (namespace) => {
    const en = flatten(messages.en[namespace]);
    const ru = flatten(messages.ru[namespace]);
    expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort());
  });

  it.each(NAMESPACES)('%s: every message is filled and uses the same arguments', (namespace) => {
    const en = flatten(messages.en[namespace]);
    const ru = flatten(messages.ru[namespace]);
    for (const [key, text] of Object.entries(en)) {
      expect(text.trim(), `en ${namespace}.${key}`).not.toBe('');
      expect(ru[key]?.trim(), `ru ${namespace}.${key}`).not.toBe('');
      expect(argumentsOf(ru[key] ?? ''), `${namespace}.${key}`).toEqual(argumentsOf(text));
    }
  });
});
