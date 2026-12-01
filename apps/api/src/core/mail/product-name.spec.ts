import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { describe, expect, it } from 'vitest';
import { productName, productNameFromFile } from './product-name.js';

describe('product name for letters', () => {
  it('prefers PRODUCT_NAME from the environment', async () => {
    expect(await productName('  From env  ')).toBe('From env');
  });

  it('reads the image file, trimmed, and ignores a missing or empty one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'product-name-'));
    const file = join(dir, 'product-name');
    expect(productNameFromFile(file)).toBeUndefined();
    writeFileSync(file, '\n');
    expect(productNameFromFile(file)).toBeUndefined();
    writeFileSync(file, 'From file\n');
    expect(productNameFromFile(file)).toBe('From file');
  });

  it('falls back to @app/config/product in development and tests', async () => {
    expect(await productName(undefined)).toBe(PRODUCT_DISPLAY_NAME);
  });
});
