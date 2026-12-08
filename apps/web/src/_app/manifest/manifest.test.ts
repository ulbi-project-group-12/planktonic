import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { describe, expect, it } from 'vitest';
import { BRAND_THEME_COLOR, manifest } from './manifest';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '../../../public');

describe('manifest', () => {
  it('names the app after the product and opens it standalone at the root', () => {
    expect(manifest()).toMatchObject({
      name: PRODUCT_DISPLAY_NAME,
      short_name: PRODUCT_DISPLAY_NAME,
      start_url: '/',
      display: 'standalone',
      theme_color: BRAND_THEME_COLOR,
    });
  });

  it('lists the brand icons, one of them maskable, and every file exists in public/', () => {
    const icons = manifest().icons ?? [];
    expect(icons.map((icon) => icon.purpose)).toEqual(['any', 'any', 'maskable']);
    for (const icon of icons) {
      expect(existsSync(join(publicDir, icon.src)), icon.src).toBe(true);
    }
  });
});
