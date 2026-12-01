import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// WCAG 1.4.11 (UL-214): a focus ring must keep 3:1 to the background. Translucent rings
// (`ring-brand-primary/40`) blend into the page and fail it; the opaque --*-ring tokens in
// tokens/colors.css are tuned to pass on surface/app/sunken. This guard keeps new code
// from bringing the alpha rings back.
const SRC = join(__dirname, '..', '..');
const ALPHA_FOCUS_RING = /(?:focus-visible|focus-within|focus):ring-[a-z-]+\/\d+/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('focus rings', () => {
  it('uses no translucent focus ring anywhere in the web app', () => {
    const offenders = sourceFiles(SRC).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(ALPHA_FOCUS_RING)].map(
        (match) => `${relative(SRC, file)}: ${match[0]}`,
      ),
    );
    expect(offenders).toEqual([]);
  });
});
