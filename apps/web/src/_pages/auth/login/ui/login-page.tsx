import type { RegistrationMode } from '@app/contracts';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { AppleSignIn } from '@/features/apple-sign-in';
import { GoogleSignIn } from '@/features/google-sign-in';
import { LegalNotice } from '@/widgets/legal-texts';
import { TwoFactorStepScope } from '@/features/two-factor-sign-in';
import { GITHUB_TERMS_URL, routes, type SignInProviders } from '@/shared/config';
import { GithubStartLink } from '@/shared/lib';
import { BrandMark } from '@/shared/ui/brand-mark';
import { buttonClassName } from '@/shared/ui/button';
import { Link } from '@/shared/ui/link';
import { Typography } from '@/shared/ui/typography';
import { LoginForm } from './login-form';

export function LoginPage({
  next,
  providers = { google: false, apple: false },
  registration,
}: { next?: string; providers?: SignInProviders; registration?: RegistrationMode } = {}) {
  const t = useTranslations('auth');
  return (
    <main className="flex min-h-[calc(100svh-4rem)] items-center justify-center bg-app p-4">
      <div className="flex w-full max-w-[400px] flex-col gap-5 rounded-2xl border border-line bg-surface p-8">
        <div className="flex items-center justify-center gap-3">
          <BrandMark className="size-10" />
          <Typography as="span" size="body-l" weight="700" className="leading-6 tracking-[-0.18px]">
            {PRODUCT_DISPLAY_NAME}
          </Typography>
        </div>
        <div className="flex flex-col items-center gap-1 text-center">
          <Typography as="h1" size="h4" weight="700" className="tracking-[-0.12px]">
            {t('login.title')}
          </Typography>
          <Typography as="p" size="body-s" color="text-secondary">
            {t('brand.tagline')}
          </Typography>
        </div>
        {/* An external sign-in that needs the second factor swaps every method for the code form. */}
        <TwoFactorStepScope next={next}>
          <LoginForm next={next} />
          <div aria-hidden className="flex w-full items-center gap-3">
            <div className="h-px flex-1 bg-line" />
            <span className="text-body-xs leading-6 text-fg-muted">{t('login.or')}</span>
            <div className="h-px flex-1 bg-line" />
          </div>
          <NextLink
            href={routes.emailLinkSignIn(next)}
            className={buttonClassName({
              variant: 'secondary',
              size: 'l',
              fullWidth: true,
              className: 'text-[15px] leading-6',
            })}
          >
            {t('login.emailLink')}
          </NextLink>
          {providers.google ? <GoogleSignIn next={next} mode="signin" /> : null}
          {providers.apple ? <AppleSignIn next={next} mode="signin" /> : null}
          <GithubStartLink
            href={routes.githubSignIn(next)}
            className={buttonClassName({
              variant: 'secondary',
              size: 'l',
              fullWidth: true,
              className: 'text-[15px] leading-6',
            })}
          >
            {t('login.github')}
          </GithubStartLink>
          {/* GitHub's own terms. */}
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
          {/* An external sign-in creates the account when none matches. Nobody is asked to accept
            our texts here, so no button sends a consent (UL-956). */}
          <LegalNotice mode="signin" />
        </TwoFactorStepScope>
        <Typography as="p" size="body-s" color="text-secondary" className="text-center leading-6">
          {registration === 'closed' ? (
            t('login.registrationClosed')
          ) : (
            <>
              {t('login.noAccount')}{' '}
              <Link href={routes.register(next)} className="font-bold leading-6">
                {t('login.register')}
              </Link>
            </>
          )}
        </Typography>
      </div>
    </main>
  );
}
