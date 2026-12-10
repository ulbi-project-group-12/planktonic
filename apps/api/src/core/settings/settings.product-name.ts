import { productName } from '../mail/product-name.js';
import type { SettingsService } from './settings.service.js';

/**
 * The product name letters and TOTP use (UL-545 `product.name`): the env or admin value, otherwise
 * the build's own name (the image file in production, @app/config/product in development).
 */
export function settingsProductName(settings: SettingsService): Promise<string> {
  const { value, source } = settings.describe('product.name');
  return productName(source === 'default' ? undefined : (value as string));
}
