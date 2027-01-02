import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { BrandMark, Typography } from '@/shared/ui';
import { useTranslations } from 'next-intl';
import type { LandingLinks } from '../model/links';
import { AppHostLink } from './app-host-link';

// The look of the shared nav link on the router's <Link>: the shared one renders a plain <a>,
// which reloads the whole document for an in-app address.
const footerLinkClassName =
  'rounded-md px-2 py-1 text-body-s leading-5 text-fg-secondary outline-none transition-colors hover:bg-sunken hover:text-fg-primary focus-visible:ring-3 focus-visible:ring-brand-ring';

/** The landing footer: the wordmark, the entry links, the privacy policy and the product line. */
export function LandingFooter({ links }: Readonly<{ links: LandingLinks }>) {
  const t = useTranslations('landing.footer');
  return (
    <footer>
      <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-4 px-4 py-8 mobile-xl:flex-row mobile-xl:items-center desktop-s:px-6">
        <div className="flex items-center gap-2">
          <BrandMark className="size-6" />
          <Typography size="body-s" color="text-secondary">
            {t('tagline', { product: PRODUCT_DISPLAY_NAME })}
          </Typography>
        </div>
        <nav aria-label={t('navLabel')} className="flex flex-wrap items-center gap-1">
          <AppHostLink href={links.login} external={links.external} className={footerLinkClassName}>
            {t('logIn')}
          </AppHostLink>
          {links.register === null ? null : (
            <AppHostLink
              href={links.register}
              external={links.external}
              className={footerLinkClassName}
            >
              {t('register')}
            </AppHostLink>
          )}
          <AppHostLink
            href={links.privacy}
            external={links.external}
            className={footerLinkClassName}
          >
            {t('privacy')}
          </AppHostLink>
        </nav>
      </div>
    </footer>
  );
}
