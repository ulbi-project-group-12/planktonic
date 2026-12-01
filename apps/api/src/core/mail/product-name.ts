// The product's display name for letters. Order:
//   1. PRODUCT_NAME from the environment (the image exports the build arg; empty when not given);
//   2. the `product-name` file the image build writes next to `dist` from @app/config/product;
//   3. development and tests: @app/config/product itself, through a dynamic import. That package
//      is a dev dependency with TypeScript source, so it is not in the image; the image never
//      reaches step 3.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** `/app/product-name` in the image: three levels up from `dist/core/mail/`. */
export const PRODUCT_NAME_FILE = fileURLToPath(new URL('../../../product-name', import.meta.url));

let cached: string | undefined;

/** The name from the image file, or undefined when there is none (development, tests). */
export function productNameFromFile(file: string = PRODUCT_NAME_FILE): string | undefined {
  if (!existsSync(file)) return undefined;
  const value = readFileSync(file, 'utf8').trim();
  return value || undefined;
}

export async function productName(fromEnv: string | undefined): Promise<string> {
  const value = fromEnv?.trim();
  if (value) return value;
  cached ??= productNameFromFile() ?? (await import('@app/config/product')).PRODUCT_DISPLAY_NAME;
  return cached;
}
