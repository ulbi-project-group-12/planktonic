import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// @app/config is a dev dependency that ships TypeScript source, so the api image cannot load it.
// A static import of it in runtime code crashes the container at start (seen on staging after
// UL-458). Only specs and the dev fallback in product-name.ts (a dynamic import) may use it.
const SRC = join(import.meta.dirname, '..', '..');

// `import x from '@app/config…'`, `export … from '@app/config…'` and the side-effect form
// `import '@app/config…'`. A dynamic `import('@app/config…')` (the dev fallback) does not match.
const STATIC_CONFIG_IMPORT = /(?:\bfrom\s*|^\s*import\s+)['"]@app\/config/m;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe('the static-import pattern', () => {
  it.each([
    "import { X } from '@app/config/product';",
    "export { X } from '@app/config/product';",
    "import '@app/config/product';",
  ])('catches %s', (line) => {
    expect(STATIC_CONFIG_IMPORT.test(line)).toBe(true);
  });

  it('allows the dynamic dev fallback', () => {
    expect(STATIC_CONFIG_IMPORT.test("await import('@app/config/product')")).toBe(false);
  });
});

describe('runtime imports', () => {
  it('no runtime file imports @app/config statically', () => {
    const offenders = files(SRC)
      .filter((f) => f.endsWith('.ts') && !/\.(spec|int-spec|test)\.ts$/.test(f))
      .filter((f) => STATIC_CONFIG_IMPORT.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
