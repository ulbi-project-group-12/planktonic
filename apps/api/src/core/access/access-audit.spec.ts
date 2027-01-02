import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { appRoutes } from './app-routes.testing.js';

const TABLE = new URL('../../../../../docs/access-audit.md', import.meta.url);

/** `GET /a`, or `PUT`, `DELETE /a` in one code span or several; the paths are without `/api`. */
function routesOf(table: string): Set<string> {
  const named = new Set<string>();
  for (const [, methods, path] of table.matchAll(/`((?:[A-Z]+(?:`, `|, ))*[A-Z]+) (\/[^`\s]*)`/g)) {
    for (const method of methods!.match(/[A-Z]+/g)!) named.add(`${method} ${path!}`);
  }
  return named;
}

it('docs/access-audit.md names every route of the app, and none that does not exist', async () => {
  const named = routesOf(readFileSync(TABLE, 'utf8'));
  const routes = (await appRoutes()).map(({ method, path }) => `${method} ${path.slice(4)}`);
  expect(routes.length).toBeGreaterThan(0);

  const missing = routes.filter((route) => !named.has(route));
  expect(missing, 'Add a row with a negative test to docs/access-audit.md').toEqual([]);
  const stale = [...named].filter((route) => !routes.includes(route));
  expect(stale, 'docs/access-audit.md names routes the app does not have').toEqual([]);
});
