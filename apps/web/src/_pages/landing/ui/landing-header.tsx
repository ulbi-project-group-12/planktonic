import Link from 'next/link';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { LocaleSwitcher } from '@/features/locale-switch';
import { routes } from '@/shared/config';
import { BrandMark, Link as UiLink } from '@/shared/ui';
import type { LandingLinks } from '../model/links';
import { LandingCta, LandingLoginButton } from './landing-cta';

/**
 * The landing header: the logo, anchors to the sections, the language switch and the entry
 * actions. There is no theme switch: the landing follows the system theme (UL-584). Sticky,
 * so the sign-up button is always at hand while scrolling.
 */
export function LandingHeader({ links }: Readonly<{ links: LandingLinks }>) {
  const t = useTranslations('landing.header');
  return (
    <header className="sticky top-0 z-10 border-b border-line bg-surface">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 desktop-s:px-6">
        <Link
          href={routes.home()}
          className="flex items-center gap-2 rounded-button px-1 py-1 text-fg-primary outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
        >
          <BrandMark className="size-8" />
          {/* On a phone the language switch needs the room: the mark stays, the name is still
              the link's accessible name. */}
          <span className="sr-only text-body font-bold mobile-l:not-sr-only">
            {PRODUCT_DISPLAY_NAME}
          </span>
        </Link>
        <nav aria-label={t('sectionsLabel')} className="hidden items-center gap-1 desktop-s:flex">
          <UiLink href="#how" variant="nav">
            {t('howLink')}
          </UiLink>
          <UiLink href="#features" variant="nav">
            {t('featuresLink')}
          </UiLink>
        </nav>
        <div className="flex items-center gap-2">
          <LocaleSwitcher />
          <LandingLoginButton links={links} size="m" />
          <LandingCta links={links} size="m" className="hidden mobile-xl:inline-flex" />
        </div>
      </div>
    </header>
  );
}
