import type { RegistrationMode } from '@app/contracts';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { AppleSignIn } from '@/features/apple-sign-in';
import { GoogleSignIn } from '@/features/google-sign-in';
import { LegalNotice, SHOWN_TEXTS } from '@/widgets/legal-texts';
import { TwoFactorStepScope } from '@/features/two-factor-sign-in';
import { GITHUB_TERMS_URL, routes, type SignInProviders } from '@/shared/config';
import { GithubStartLink } from '@/shared/lib';
import { BrandMark } from '@/shared/ui/brand-mark';
import { buttonClassName } from '@/shared/ui/button';
import { Link } from '@/shared/ui/link';
import { Typography } from '@/shared/ui/typography';
import { RegisterForm } from './register-form';
import { InviteOnly, RegistrationNote } from './registration-gate';

/**
 * Registration screen per the Figma mockup (card.register): a 400 px card, 32 px padding,
 * 20 px between every block — logo, heading, the form's fields and the footer link.
 *
 * `registration` (UL-962) decides what stands between the heading and the footer: a note when
 * registration is closed, or is by invitation only and this browser keeps none. Without it (the api
 * did not say) the form is shown, and the api answers.
 */
export function RegisterPage({
  next,
  providers = { google: false, apple: false },
  registration,
}: { next?: string; providers?: SignInProviders; registration?: RegistrationMode } = {}) {
  const t = useTranslations('auth');
  // An external sign-in that needs the second factor swaps every method for the code form.
  const methods = (
    <TwoFactorStepScope next={next}>
      <RegisterForm next={next} />
      <div aria-hidden className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-line" />
        <span className="text-body-xs leading-6 text-fg-muted">{t('register.or')}</span>
        <div className="h-px flex-1 bg-line" />
      </div>
      {/* The form gates its submit on a checkbox. The external buttons cannot carry one through
            their flows, so there the affirmative action is the click itself: this line stands before
            the buttons and names both texts, and each button sends their versions. */}
      <LegalNotice mode="signup" />
      {providers.google ? <GoogleSignIn next={next} mode="signup" consent={SHOWN_TEXTS} /> : null}
      {providers.apple ? <AppleSignIn next={next} mode="signup" consent={SHOWN_TEXTS} /> : null}
      <GithubStartLink
        href={routes.githubSignIn(next, SHOWN_TEXTS)}
        className={buttonClassName({
          variant: 'secondary',
          size: 'l',
          fullWidth: true,
          className: 'text-[15px] leading-6',
        })}
      >
        {t('register.github')}
      </GithubStartLink>
      {/* GitHub's own terms; ours are named above. */}
      <Typography as="p" size="body-xs" color="text-secondary" className="text-center">
        {t.rich('github.terms', {
          terms: (chunks) => (
            <Link
              href={GITHUB_TERMS_URL}
              target="_blank"
              rel="noopener noreferrer"
              variant="external"
              className="text-body-xs"
            >
              {chunks}
            </Link>
          ),
        })}
      </Typography>
    </TwoFactorStepScope>
  );
  return (
    <main className="flex min-h-[calc(100svh-4rem)] items-center justify-center bg-app p-4">
      <div className="flex w-full max-w-[400px] flex-col gap-5 rounded-xl border border-line bg-surface p-8">
        <div className="flex items-center justify-center gap-3">
          <BrandMark className="size-10" />
          <Typography as="span" size="body-l" weight="700" className="leading-6 tracking-[-0.18px]">
            {PRODUCT_DISPLAY_NAME}
          </Typography>
        </div>
        <div className="flex flex-col items-center gap-1 text-center">
          <Typography as="h1" size="h4" weight="700" className="tracking-[-0.12px]">
            {t('register.title')}
          </Typography>
          <Typography as="p" size="body-s" color="text-secondary">
            {t('brand.tagline')}
          </Typography>
        </div>
        {registration === 'closed' ? (
          <RegistrationNote reason="closed" />
        ) : registration === 'invite_only' ? (
          <InviteOnly>{methods}</InviteOnly>
        ) : (
          methods
        )}
        <Typography as="p" size="body-s" color="text-secondary" className="text-center leading-6">
          {t('register.hasAccount')}{' '}
          <Link href={routes.login(next)} className="font-bold">
            {t('register.signIn')}
          </Link>
        </Typography>
      </div>
    </main>
  );
}
