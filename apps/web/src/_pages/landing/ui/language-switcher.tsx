import { cn, LOCALE_QUERY, LOCALES, type Locale } from '@/shared/lib';
import type { LandingDictionary } from '../config/dictionaries';

/** The address a switcher link points to; the proxy stores the choice and drops the query. */
export function languageSwitchHref(locale: Locale): string {
  return `/?${LOCALE_QUERY}=${locale}`;
}

interface LanguageSwitcherProps {
  locale: Locale;
  labels: LandingDictionary['languageSwitcher'];
  className?: string;
}

/**
 * EN/RU in the landing header (UL-449). Plain links, not a client widget: a click is a full
 * load of `/?lang=…`, the proxy remembers the choice in a cookie and redirects back to `/`,
 * so it works without JS, and the next visit opens in the chosen language. Each link
 * carries the language's own name for screen readers (`English`, `Русский`, read in that
 * language), and the current one is marked with `aria-current`.
 */
export function LanguageSwitcher({ locale, labels, className }: LanguageSwitcherProps) {
  return (
    <div
      role="group"
      aria-label={labels.label}
      className={cn('flex items-center gap-0.5 rounded-button border border-line p-0.5', className)}
    >
      {LOCALES.map((option) => {
        const current = option === locale;
        const { short, name } = labels.options[option];
        return (
          <a
            key={option}
            href={languageSwitchHref(option)}
            hrefLang={option}
            lang={option}
            aria-current={current ? 'true' : undefined}
            className={cn(
              'flex h-7 min-w-9 items-center justify-center rounded-md px-2 text-caption font-bold outline-none transition-colors focus-visible:ring-3 focus-visible:ring-brand-ring desktop-s:h-8',
              current
                ? 'bg-brand-subtle text-brand-text'
                : 'text-fg-secondary hover:bg-sunken hover:text-fg-primary',
            )}
          >
            <span aria-hidden>{short}</span>
            <span className="sr-only">{name}</span>
          </a>
        );
      })}
    </div>
  );
}
