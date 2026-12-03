import { readFileSync } from 'node:fs';

/**
 * Accessible names come from the web app's English catalog (apps/web/messages/en), not from
 * literals in the tests: a copy edit in the catalog changes the test's expectation with it, and
 * no test hard-codes UI text in either language. The browser is pinned to English in
 * playwright.config.ts, so the app renders this catalog.
 */
const catalogDir = new URL('../../apps/web/messages/en/', import.meta.url);
const namespaces = new Map<string, unknown>();

function lookup(namespace: string, path: string[]): unknown {
  if (!namespaces.has(namespace)) {
    namespaces.set(
      namespace,
      JSON.parse(readFileSync(new URL(`${namespace}.json`, catalogDir), 'utf8')) as unknown,
    );
  }
  let node = namespaces.get(namespace);
  for (const segment of path) {
    node =
      typeof node === 'object' && node !== null
        ? (node as Record<string, unknown>)[segment]
        : undefined;
  }
  return node;
}

/**
 * The English text of `key` (`namespace.path.to.message`, as `useTranslations` sees it) with
 * simple `{name}` arguments filled in. ICU plurals and rich-text tags are not supported: use a
 * role or a regular expression for those.
 */
export function t(key: string, values: Record<string, string> = {}): string {
  const [namespace, ...path] = key.split('.');
  const message = namespace === undefined ? undefined : lookup(namespace, path);
  if (typeof message !== 'string') throw new Error(`No English message for ${key}`);
  return message.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
}
