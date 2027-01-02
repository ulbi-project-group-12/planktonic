import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { appRoutes } from './app-routes.testing.js';

const TABLE = new URL('../../../../../docs/access-audit.md', import.meta.url);

const routeSection = (document: string): string =>
  document.split(/^(?=## )/m).find((part) => part.startsWith('## 2. ')) ?? '';

/**
 * The routes that have a row: those in the first cell of the tables of section 2. A route that is
 * only mentioned, in another cell, in the text or in another section, has none. The cell says
 * `GET /a`, or `PUT`, `DELETE /a` for two methods of one path; the paths are without `/api`.
 */
function routesOf(document: string): Set<string> {
  const named = new Set<string>();
  for (const [, cell] of routeSection(document).matchAll(/^\|([^|]*)\|/gm)) {
    for (const [, methods, path] of cell!.matchAll(
      /`((?:[A-Z]+(?:`, `|, ))*[A-Z]+) (\/[^`\s]*)`/g,
    )) {
      for (const method of methods!.match(/[A-Z]+/g)!) named.add(`${method} ${path!}`);
    }
  }
  return named;
}

/**
 * The first cells of the rows of section 2 that name a route and no negative test. The cell of the
 * tests stands before the `A↔B` one; the tables have different columns, so each header is read.
 */
function rowsWithoutTest(document: string): string[] {
  const empty: string[] = [];
  let column: number | undefined;
  for (const line of routeSection(document).split('\n')) {
    if (!line.startsWith('|')) {
      column = undefined;
      continue;
    }
    const cells = line.split('|').map((cell) => cell.trim());
    if (column === undefined) column = cells.indexOf('A↔B') - 1;
    else if (/`[A-Z]+ \//.test(cells[1]!) && /^[-—]*$/.test(cells[column] ?? '')) {
      empty.push(cells[1]!);
    }
  }
  return empty;
}

it('takes a route from its own row only, not from a mention of it', () => {
  const row = '| `POST /a/:id` | rule | test | — |\n';
  const document = [
    '## 1. Rules\n\n| `GET /rule` | x |\n',
    '## 2. HTTP\n\nSee `GET /text`.\n\n### 2.1. First\n\n| Entry | Rule | Test | Gap |\n| --- | --- | --- | --- |\n',
    row,
    '| `PUT`, `DELETE /b`, `GET /c` | like `POST /a/:id` | test | — |\n\n### 2.2. Second\n\n| `GET /d` | rule | test | — |\n',
    '## 6. Gaps\n\n- `POST /a/:id`: no test.\n\n| `POST /a/:id` | x |\n',
  ].join('\n');
  const others = ['PUT /b', 'DELETE /b', 'GET /c', 'GET /d'];

  expect([...routesOf(document)]).toEqual(['POST /a/:id', ...others]);
  expect([...routesOf(document.replace(row, ''))]).toEqual(others);
});

it('finds the rows without a test by the header of their own table', () => {
  const document = [
    '## 2. HTTP\n',
    '| Entry | Rule | Access | Test | A↔B | Gap |\n| --- | --- | --- | --- | --- | --- |',
    '| `GET /a` | rule | yes | test | no | — |',
    '| `GET /b` | rule | yes |  | no | — |',
    '| `PUT`, `DELETE /c` | rule | yes | — | no | UL-1 |',
    '| The worker | rule | yes |  | no | — |\n',
    '| Entry | Access | Test | A↔B | Gap |\n| --- | --- | --- | --- | --- |',
    '| `GET /d` |  | test | no |  |',
    '| `GET /e` | yes |  | no | — |\n',
    '## 3. Sockets\n\n| Entry | Test | A↔B |\n| --- | --- | --- |\n| `GET /f` |  | no |',
  ].join('\n');

  expect(rowsWithoutTest(document)).toEqual(['`GET /b`', '`PUT`, `DELETE /c`', '`GET /e`']);
});

it('docs/access-audit.md has a row with a test for every route of the app, and none for another', async () => {
  const table = readFileSync(TABLE, 'utf8');
  const named = routesOf(table);
  const routes = (await appRoutes()).map(({ method, path }) => `${method} ${path.slice(4)}`);
  expect(routes.length).toBeGreaterThan(0);

  const missing = routes.filter((route) => !named.has(route));
  expect(
    missing,
    'Add a row for each route to a table of section 2 of docs/access-audit.md',
  ).toEqual([]);
  const stale = [...named].filter((route) => !routes.includes(route));
  expect(
    stale,
    'Section 2 of docs/access-audit.md has rows for routes the app does not have',
  ).toEqual([]);
  expect(
    rowsWithoutTest(table),
    'Rows of section 2 of docs/access-audit.md that say nothing about a negative test',
  ).toEqual([]);
});
