'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Suspense } from 'react';
import { LOCALES, setLocaleHref } from '@/shared/i18n';
import { cn } from '@/shared/lib';

interface LocaleSwitcherProps {
  /** Where to come back after switching; the current page with its query by default. */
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
  const pathname = usePathname();
  if (returnTo !== undefined) return <LocaleLinks returnTo={returnTo} className={className} />;
  // `useSearchParams` needs a Suspense boundary on a prerendered page; until the query is
  // known the links come back to the bare path.
  return (
    <Suspense fallback={<LocaleLinks returnTo={pathname} className={className} />}>
      <CurrentPageLocaleLinks pathname={pathname} className={className} />
    </Suspense>
  );
}

/** Comes back to the current page with its query (`?next=…`, an invite token and the like). */
function CurrentPageLocaleLinks({ pathname, className }: { pathname: string; className?: string }) {
  const query = useSearchParams().toString();
  return <LocaleLinks returnTo={query ? `${pathname}?${query}` : pathname} className={className} />;
}

function LocaleLinks({ returnTo, className }: { returnTo: string; className?: string }) {
  const t = useTranslations('common.localeSwitcher');
  const current = useLocale();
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
            href={setLocaleHref(locale, returnTo)}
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
