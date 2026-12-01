// The product's display name for letters. In the image it comes from PRODUCT_NAME (the Dockerfile
// exports the build arg; env validation requires it whenever a real mail transport is on). The
// image cannot import @app/config/product: that package is a dev dependency and ships TypeScript
// source. Development and tests have it, so they fall back to it here; the image never reaches
// the import.

let fallback: string | undefined;

export async function productName(fromEnv: string | undefined): Promise<string> {
  const value = fromEnv?.trim();
  if (value) return value;
  fallback ??= (await import('@app/config/product')).PRODUCT_DISPLAY_NAME;
  return fallback;
}
