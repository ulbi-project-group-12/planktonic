import type { ReactNode } from 'react';
import { Avatar, Typography } from '@/shared/ui';
import { useTranslations } from 'next-intl';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { LandingLinks } from '../model/links';
import { LandingCta, LandingLoginButton } from './landing-cta';

function MockMessage({
  name,
  time,
  edited,
  children,
}: Readonly<{ name: string; time: string; edited?: string; children: ReactNode }>) {
  return (
    <div className="flex gap-3">
      <Avatar name={name} size="m" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-baseline gap-2">
          <Typography size="body-xs" weight="700">
            {name}
          </Typography>
          <Typography size="caption" color="text-muted">
            {time}
          </Typography>
        </div>
        <Typography as="div" size="body-s" className="wrap-break-word">
          {children}
          {edited ? (
            <Typography size="caption" color="text-muted" className="ml-1">
              ({edited})
            </Typography>
          ) : null}
        </Typography>
      </div>
    </div>
  );
}

const richTags = {
  b: (chunks: ReactNode) => <strong>{chunks}</strong>,
  code: (chunks: ReactNode) => (
    <code className="rounded-sm bg-sunken px-1 font-mono text-[0.9em]">{chunks}</code>
  ),
};

/**
 * The chat mockup: only what works today — a channel conversation with Markdown (bold, code,
 * a list) and an edited message. Pure markup on the design tokens, no interactivity: an
 * illustration, not a prototype.
 */
function ChatMockup() {
  const t = useTranslations('landing.mockup');
  return (
    <div
      aria-hidden
      className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-4 shadow-elevation-1 desktop-s:p-5"
    >
      <div className="flex items-center gap-2 border-b border-line pb-3">
        <Typography weight="700" size="body-s">
          {t('channel')}
        </Typography>
        <Typography size="caption" color="text-muted">
          {t('members')}
        </Typography>
      </div>
      <MockMessage name={t('first.name')} time={t('first.time')}>
        {t.rich('first.text', richTags)}
      </MockMessage>
      <MockMessage name={t('second.name')} time={t('second.time')} edited={t('edited')}>
        {t.rich('second.text', richTags)}
      </MockMessage>
      <MockMessage name={t('third.name')} time={t('third.time')}>
        <p>{t('third.text')}</p>
        <ul className="list-disc pl-5">
          <li>{t('third.items.first')}</li>
          <li>{t('third.items.second')}</li>
        </ul>
      </MockMessage>
    </div>
  );
}

/** Hero: the promise, the main CTA and the product scenario in one screen. */
export function HeroSection({ links }: Readonly<{ links: LandingLinks }>) {
  const t = useTranslations('landing.hero');
  return (
    <section className="border-b border-line">
      <div className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-12 desktop-s:grid-cols-2 desktop-s:gap-16 desktop-s:px-6 desktop-s:py-20">
        <div className="flex flex-col items-start gap-6">
          <Typography
            as="h1"
            size="h3"
            weight="700"
            className="tracking-[-0.02em] desktop-s:text-h1"
          >
            {t('title')}
          </Typography>
          <Typography as="p" size="body-l" color="text-secondary" className="max-w-xl">
            {t('lead', { product: PRODUCT_DISPLAY_NAME })}
          </Typography>
          <div className="flex flex-wrap items-center gap-3">
            <LandingCta links={links} />
            <LandingLoginButton links={links} />
          </div>
          <Typography as="p" size="caption" color="text-muted">
            {t('note')}
          </Typography>
        </div>
        <ChatMockup />
      </div>
    </section>
  );
}
