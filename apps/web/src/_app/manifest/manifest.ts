import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { MetadataRoute } from 'next';

/** The brand colour (--brand-primary): the browser UI tint and the installed app's theme. */
export const BRAND_THEME_COLOR = '#6C5CE7';

/**
 * The web app manifest (served as /manifest.webmanifest). The icons come from the brand kit and
 * live in public/brand/; the favicon, SVG icon and Apple touch icon are the app/ metadata files.
 */
export function manifest(): MetadataRoute.Manifest {
  return {
    name: PRODUCT_DISPLAY_NAME,
    short_name: PRODUCT_DISPLAY_NAME,
    start_url: '/',
    display: 'standalone',
    theme_color: BRAND_THEME_COLOR,
    icons: [
      {
        src: '/brand/app-icon-square-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/brand/app-icon-square-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/brand/app-icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
