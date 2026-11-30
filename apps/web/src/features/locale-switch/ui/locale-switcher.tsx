'use client';

import { usePathname } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { LOCALES, setLocaleHref } from '@/shared/i18n';
import { cn } from '@/shared/lib';

interface LocaleSwitcherProps {
  /** Where to come back after switching; the current page by default. */
  returnTo?: string;
  className?: string;
}

/**
 * EN/RU (UL-450), for the landing header now and the app header later. Plain links to
 * `/set-locale`, which stores the choice in a cookie and returns to this page, so it works
 * without JS and the next visit opens in the chosen language.
 *
 * Accessibility: a labelled group («Language»); each link reads the language's own name in
 * that language (`English`, `Русский`); the current one carries `aria-current`.
 */
export function LocaleSwitcher({ returnTo, className }: LocaleSwitcherProps) {
  const t = useTranslations('common.localeSwitcher');
  const current = useLocale();
  const pathname = usePathname();
  return (
    <div
      role="group"
      aria-label={t('label')}
      className={cn('flex items-center gap-0.5 rounded-button border border-line p-0.5', className)}
    >
      {LOCALES.map((locale) => {
        const active = locale === current;
        return (
          <a
            key={locale}
            href={setLocaleHref(locale, returnTo ?? pathname)}
            hrefLang={locale}
            lang={locale}
            aria-current={active ? 'true' : undefined}
            className={cn(
              'flex h-7 min-w-9 items-center justify-center rounded-md px-2 text-caption font-bold outline-none transition-colors focus-visible:ring-3 focus-visible:ring-brand-ring desktop-s:h-8',
              active
                ? 'bg-brand-subtle text-brand-text'
                : 'text-fg-secondary hover:bg-sunken hover:text-fg-primary',
            )}
          >
            <span aria-hidden>{locale.toUpperCase()}</span>
            <span className="sr-only">{t(`names.${locale}`)}</span>
          </a>
        );
      })}
    </div>
  );
}
