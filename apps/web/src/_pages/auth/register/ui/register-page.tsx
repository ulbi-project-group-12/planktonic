import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { AppleSignIn } from '@/features/apple-sign-in';
import { GoogleSignIn } from '@/features/google-sign-in';
import { TwoFactorStepScope } from '@/features/two-factor-sign-in';
import { routes } from '@/shared/config';
import { BrandMark } from '@/shared/ui/brand-mark';
import { buttonClassName } from '@/shared/ui/button';
import { Link } from '@/shared/ui/link';
import { Typography } from '@/shared/ui/typography';
import { RegisterForm } from './register-form';

/**
 * Registration screen per the Figma mockup (card.register): a 400 px card, 32 px padding,
 * 20 px between every block — logo, heading, the form's fields and the footer link.
 */
export function RegisterPage({ next }: { next?: string } = {}) {
  const t = useTranslations('auth');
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
        {/* An external sign-in that needs the second factor swaps every method for the code form. */}
        <TwoFactorStepScope next={next}>
          <RegisterForm next={next} />
          <div aria-hidden className="flex w-full items-center gap-3">
            <div className="h-px flex-1 bg-line" />
            <span className="text-body-xs leading-6 text-fg-muted">{t('register.or')}</span>
            <div className="h-px flex-1 bg-line" />
          </div>
          {/* A plain anchor, never the router: the api's start route answers with a redirect
            chain to GitHub and back, and only a full navigation can follow it. */}
          <a
            href={routes.githubSignIn(next)}
            className={buttonClassName({
              variant: 'secondary',
              size: 'l',
              fullWidth: true,
              className: 'text-[15px] leading-6',
            })}
          >
            {t('register.github')}
          </a>
          {/* The password form gates its submit on the same consent; the OAuth path cannot
            carry the checkbox through the redirect chain, so its affirmative action is the
            click itself, named by this copy. A GitHub sign-in can create an account from
            /login too, so the login page shows the same line under its GitHub button. */}
          <Typography as="p" size="body-xs" color="text-secondary" className="text-center">
            {t.rich('github.terms', {
              terms: (chunks) => (
                <Link
                  href="https://docs.github.com/en/site-policy/github-terms/github-terms-of-service"
                  target="_blank"
                  rel="noopener noreferrer"
                  variant="inline"
                  className="text-body-xs"
                >
                  {chunks}
                </Link>
              ),
            })}
          </Typography>
          {/* Last of the sign-in methods: a server without Google or Apple sign-in drops these
            after the page is shown, and nothing to press may move up under the pointer (UL-836). */}
          <GoogleSignIn next={next} mode="signup" />
          <AppleSignIn next={next} mode="signup" />
        </TwoFactorStepScope>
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
