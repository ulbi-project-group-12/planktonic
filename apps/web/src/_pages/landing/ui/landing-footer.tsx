import Link from 'next/link';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { routes } from '@/shared/config';
import { Typography } from '@/shared/ui';
import { useTranslations } from 'next-intl';

// The look of the shared nav link on the router's <Link>: the shared one renders a plain <a>,
// which reloads the whole document for an in-app address.
const footerLinkClassName =
  'rounded-md px-2 py-1 text-body-s leading-5 text-fg-secondary outline-none transition-colors hover:bg-sunken hover:text-fg-primary focus-visible:ring-3 focus-visible:ring-brand-ring';

/** The landing footer: the wordmark, the entry links and the product line. */
export function LandingFooter() {
  const t = useTranslations('landing.footer');
  return (
    <footer>
      <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-4 px-4 py-8 mobile-xl:flex-row mobile-xl:items-center desktop-s:px-6">
        <div className="flex items-center gap-2">
          <span
            aria-hidden
            className="flex size-6 items-center justify-center rounded-md bg-brand-primary text-micro font-bold text-on-brand"
          >
            {PRODUCT_DISPLAY_NAME.slice(0, 2)}
          </span>
          <Typography size="body-s" color="text-secondary">
            {t('tagline', { product: PRODUCT_DISPLAY_NAME })}
          </Typography>
        </div>
        <nav aria-label={t('navLabel')} className="flex items-center gap-1">
          <Link href={routes.login()} className={footerLinkClassName}>
            {t('logIn')}
          </Link>
          <Link href={routes.register()} className={footerLinkClassName}>
            {t('register')}
          </Link>
        </nav>
      </div>
    </footer>
  );
}
