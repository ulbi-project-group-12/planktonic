import type { ReactNode } from 'react';
import { GitPullRequest } from 'lucide-react';
import { Avatar, Typography } from '@/shared/ui';
import type { LandingDictionary } from '../config/dictionaries';
import { LandingCta, LandingLoginButton } from './landing-cta';

function MockMessage({
  name,
  time,
  children,
}: Readonly<{ name: string; time: string; children: ReactNode }>) {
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
        <Typography as="p" size="body-s" className="wrap-break-word">
          {children}
        </Typography>
      </div>
    </div>
  );
}

/**
 * The chat mockup: the main product scenario in miniature — a problem is discussed,
 * a task is created from the message, the PR arrives from GitHub. Pure markup on the
 * design tokens, no interactivity: an illustration, not a prototype.
 */
function ChatMockup({ t }: Readonly<{ t: LandingDictionary['mockup'] }>) {
  return (
    <div
      aria-hidden
      className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-4 shadow-elevation-1 desktop-s:p-5"
    >
      <div className="flex items-center gap-2 border-b border-line pb-3">
        <Typography weight="700" size="body-s">
          {t.channel}
        </Typography>
        <Typography size="caption" color="text-muted">
          {t.members}
        </Typography>
      </div>
      <MockMessage name={t.first.name} time={t.first.time}>
        {t.first.text}
      </MockMessage>
      <MockMessage name={t.second.name} time={t.second.time}>
        {t.second.text}
      </MockMessage>
      <div className="ml-11 flex flex-col gap-1 rounded-xl border border-line bg-sunken px-3 py-2">
        <div className="flex items-center gap-2">
          <Typography
            size="caption"
            weight="700"
            color="brand-primary"
            className="dark:text-brand-text"
          >
            PL-42
          </Typography>
          <Typography size="caption" weight="700">
            {t.task.title}
          </Typography>
        </div>
        <Typography size="caption" color="text-secondary">
          {t.task.meta}
        </Typography>
      </div>
      <MockMessage name="GitHub" time={t.github.time}>
        <span className="inline-flex items-center gap-1">
          <GitPullRequest className="inline size-4 text-success" aria-hidden />
          {t.github.text}
        </span>
      </MockMessage>
    </div>
  );
}

/** Hero: the promise, the main CTA and the product scenario in one screen. */
export function HeroSection({
  t,
  mockup,
  cta,
}: Readonly<{
  t: LandingDictionary['hero'];
  mockup: LandingDictionary['mockup'];
  cta: LandingDictionary['cta'];
}>) {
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
            {t.title}
          </Typography>
          <Typography as="p" size="body-l" color="text-secondary" className="max-w-xl">
            {t.lead}
          </Typography>
          <div className="flex flex-wrap items-center gap-3">
            <LandingCta labels={cta} />
            <LandingLoginButton label={cta.logIn} />
          </div>
          <Typography as="p" size="caption" color="text-muted">
            {t.note}
          </Typography>
        </div>
        <ChatMockup t={mockup} />
      </div>
    </section>
  );
}
