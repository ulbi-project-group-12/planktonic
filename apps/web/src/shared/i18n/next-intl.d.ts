import type { Locale } from './config';
import type { formats } from './formats';
import type { Messages } from './messages';

// Typed keys, locales and format names for every next-intl call (UL-450).
declare module 'next-intl' {
  interface AppConfig {
    Locale: Locale;
    Messages: Messages;
    Formats: typeof formats;
  }
}
