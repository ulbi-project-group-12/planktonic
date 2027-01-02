import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { Typography } from '@/shared/ui/typography';
import { PrivacyLink } from './privacy-link';
import { TermsLink } from './terms-link';

/**
 * The line about our own texts next to the external sign-in buttons. `signup` asks: a press on a
 * button below it is the consent, so the page sends `SHOWN_TEXTS` with it. `signin` only informs
 * that such a sign-in can create an account: nobody is asked there and nothing is sent.
 */
export function LegalNotice({ mode }: { mode: 'signup' | 'signin' }) {
  const t = useTranslations('auth');
  return (
    <Typography as="div" size="body-xs" color="text-secondary" className="text-center">
      {t.rich(mode === 'signup' ? 'legalNotice.signUp' : 'legalNotice.signIn', {
        product: PRODUCT_DISPLAY_NAME,
        terms: (chunks) => <TermsLink>{chunks}</TermsLink>,
        policy: (chunks) => <PrivacyLink className="text-body-xs">{chunks}</PrivacyLink>,
      })}
    </Typography>
  );
}
