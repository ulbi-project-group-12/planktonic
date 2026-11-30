import Link from 'next/link';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { ThemeSwitcher } from '@/features/theme-switch';
import { routes } from '@/shared/config';
import { Link as UiLink } from '@/shared/ui';
import type { LandingDictionary } from '../config/dictionaries';
import type { Locale } from '@/shared/lib';
import { LandingCta, LandingLoginButton } from './landing-cta';
import { LanguageSwitcher } from './language-switcher';

/**
 * The landing header: the logo, anchors to the sections, the theme switch and the
 * entry actions, the language and theme switches. Sticky, so the «Зарегистрироваться» button is always at hand while scrolling.
 */
export function LandingHeader({ locale, t }: Readonly<{ locale: Locale; t: LandingDictionary }>) {
  return (
    <header className="sticky top-0 z-10 border-b border-line bg-surface">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 desktop-s:px-6">
        <Link
          href={routes.home()}
          className="flex items-center gap-2 rounded-button px-1 py-1 text-fg-primary outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
        >
          <span
            aria-hidden
            className="flex size-8 items-center justify-center rounded-button bg-brand-primary text-caption font-bold text-on-brand"
          >
            {PRODUCT_DISPLAY_NAME.slice(0, 2)}
          </span>
          {/* On a phone the language switch needs the room: the mark stays, the name is still
              the link's accessible name. */}
          <span className="sr-only text-body font-bold mobile-l:not-sr-only">
            {PRODUCT_DISPLAY_NAME}
          </span>
        </Link>
        <nav
          aria-label={t.header.sectionsLabel}
          className="hidden items-center gap-1 desktop-s:flex"
        >
          <UiLink href="#how" variant="nav">
            {t.header.howLink}
          </UiLink>
          <UiLink href="#features" variant="nav">
            {t.header.featuresLink}
          </UiLink>
        </nav>
        <div className="flex items-center gap-2">
          <LanguageSwitcher locale={locale} labels={t.languageSwitcher} />
          <ThemeSwitcher labels={t.theme} />
          <LandingLoginButton size="m" label={t.cta.logIn} />
          <LandingCta labels={t.cta} size="m" className="hidden mobile-xl:inline-flex" />
        </div>
      </div>
    </header>
  );
}
