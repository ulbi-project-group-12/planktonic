'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useRef, type MouseEvent } from 'react';
import { useStore } from 'zustand';
import { sessionStore } from '@/shared/api';
import {
  type Locale,
  localeName,
  LOCALES,
  rememberVisitorLocale,
  setLocaleHref,
} from '@/shared/i18n';
import { cn } from '@/shared/lib';
import { toast } from '@/shared/ui/toast';
import { useSaveLocale } from '../model/use-save-locale';

interface LocaleSwitcherProps {
  /** Where to come back after switching; the current page with its query by default. */
  returnTo?: string;
  className?: string;
}

/**
 * EN/RU (UL-450) — the landing header carries the only switcher: inside the app the language is
 * a profile setting (UL-746). Plain links to `/set-locale`, which stores the choice in a cookie
 * and returns to this page, so it works without JS and the next visit opens in the chosen
 * language.
 *
 * Signed in (UL-451), a click saves the language to the profile instead, so it follows the
 * account to other devices and into letters, and the page switches without leaving it. The
 * links stay real links: before hydration, or with a modifier key, they still go to
 * `/set-locale`.
 *
 * Accessibility: a labelled group («Language»); each link reads the language's own name in
 * that language (`localeName`: `English` for `en` in every UI language); the current one carries `aria-current`.
 */
export function LocaleSwitcher({ returnTo, className }: LocaleSwitcherProps) {
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  if (signedIn) return <ProfileLocaleLinks returnTo={returnTo} className={className} />;
  if (returnTo !== undefined)
    return <VisitorLocaleLinks returnTo={returnTo} className={className} />;
  return <CurrentPageLocaleLinks className={className} />;
}

/**
 * Comes back to the current page with its query (`?next=…`, a sign-in link token and the
 * like), already in the server HTML, so a click before hydration or without JS keeps it too.
 *
 * Deliberately no Suspense boundary: every route renders per request (the locale comes from
 * a cookie), so `useSearchParams` sees the real query on the server. Should a page with the
 * switcher ever become statically prerendered, `next build` fails with "Missing Suspense
 * boundary with useSearchParams" instead of shipping links that silently drop the query.
 */
function useCurrentPage(): string {
  const pathname = usePathname();
  const query = useSearchParams().toString();
  return query ? `${pathname}?${query}` : pathname;
}

function CurrentPageLocaleLinks({ className }: { className?: string }) {
  return <VisitorLocaleLinks returnTo={useCurrentPage()} className={className} />;
}

/**
 * A guest has no profile to update, but the choice is still a cookie write plus a refresh of
 * the server-rendered page. Unlike a navigation through `/set-locale`, `router.refresh()`
 * preserves client state — importantly the email-link sign-in step and its second-factor
 * ticket. The real links below remain the no-JS/modifier-click fallback.
 */
function useVisitorLocaleChoice() {
  const router = useRouter();
  const current = useLocale();
  // The language of the last refresh asked for. While a refresh for another language is still
  // on its way, the page on screen is not what it will render, so picking the language on
  // screen again has to refresh too (en → ru → en before the first refresh lands).
  const requestedRef = useRef<Locale>(current);
  return useCallback(
    (locale: Locale, event: MouseEvent<HTMLAnchorElement>) => {
      if (!isPlainClick(event)) return;
      event.preventDefault();
      // Written even for the language on screen: another tab may have stored a different one
      // since this page rendered, and the last click is the choice to keep.
      rememberVisitorLocale(locale);
      if (locale === current && locale === requestedRef.current) return;
      requestedRef.current = locale;
      router.refresh();
    },
    [current, router],
  );
}

function VisitorLocaleLinks({ returnTo, className }: { returnTo: string; className?: string }) {
  return (
    <LocaleLinks returnTo={returnTo} className={className} onChoose={useVisitorLocaleChoice()} />
  );
}

/** A plain click on a link, not one meant to open it elsewhere. */
function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function ProfileLocaleLinks({ returnTo, className }: { returnTo?: string; className?: string }) {
  const t = useTranslations('common.localeSwitcher');
  const current = useLocale();
  const currentPage = useCurrentPage();
  const save = useSaveLocale();
  return (
    <LocaleLinks
      returnTo={returnTo ?? currentPage}
      className={className}
      busy={save.isPending}
      onChoose={(locale, event) => {
        if (!isPlainClick(event)) return;
        event.preventDefault();
        if (locale === current || save.isPending) return;
        save.mutate(
          { data: { locale } },
          {
            onError: () => {
              toast({ palette: 'danger', title: t('saveFailed') });
            },
          },
        );
      }}
    />
  );
}

function LocaleLinks({
  returnTo,
  className,
  busy,
  onChoose,
}: {
  returnTo: string;
  className?: string;
  busy?: boolean;
  onChoose?: (locale: Locale, event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const t = useTranslations('common.localeSwitcher');
  const current = useLocale();
  return (
    <div
      role="group"
      aria-label={t('label')}
      aria-busy={busy ? true : undefined}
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
            onClick={
              onChoose
                ? (event) => {
                    onChoose(locale, event);
                  }
                : undefined
            }
            className={cn(
              'flex h-7 min-w-9 items-center justify-center rounded-md px-2 text-caption font-bold outline-none transition-colors focus-visible:ring-3 focus-visible:ring-brand-ring desktop-s:h-8',
              active
                ? 'bg-brand-subtle text-brand-text'
                : 'text-fg-secondary hover:bg-sunken hover:text-fg-primary',
            )}
          >
            <span aria-hidden>{locale.toUpperCase()}</span>
            <span className="sr-only">{localeName(locale)}</span>
          </a>
        );
      })}
    </div>
  );
}
