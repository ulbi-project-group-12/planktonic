import { productName } from '../mail/product-name.js';
import { PRODUCT_NAME_FALLBACK } from './settings.registry.js';
import type { SettingsService } from './settings.service.js';

/**
 * The product name letters and TOTP use (UL-545 `product.name`): the admin's value, otherwise
 * PRODUCT_NAME or the image file, and in development @app/config/product (a dev dependency the
 * registry cannot import).
 */
export function settingsProductName(settings: SettingsService): Promise<string> {
  const { value, source } = settings.describe('product.name');
  const name = value as string;
  return productName(source === 'default' && name === PRODUCT_NAME_FALLBACK ? undefined : name);
}
