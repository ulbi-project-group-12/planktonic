import { useId } from 'react';
import { Typography } from '@/shared/ui';
import { useTranslations } from 'next-intl';

// The scenario's order; the texts come from the dictionary by these keys.
const stepKeys = ['workspace', 'invite', 'discuss', 'direct'] as const;

/**
 * "How it works" — the flow that works today in four steps:
 * workspace → invite → channels → direct messages. The task and GitHub steps of the brief
 * join it once they ship; until then they sit under "Coming soon" in the features.
 */
export function StepsSection() {
  const t = useTranslations('landing.steps');
  const headingId = useId();
  return (
    <section id="how" className="border-b border-line bg-surface">
      <div className="mx-auto flex max-w-6xl flex-col gap-10 px-4 py-12 desktop-s:px-6 desktop-s:py-20">
        <div className="flex flex-col gap-3">
          <Typography
            id={headingId}
            as="h2"
            size="h4"
            weight="700"
            className="tracking-[-0.015em] desktop-s:text-h2"
          >
            {t('title')}
          </Typography>
          <Typography as="p" size="body-l" color="text-secondary" className="max-w-2xl">
            {t('lead')}
          </Typography>
        </div>
        <ol
          aria-labelledby={headingId}
          className="grid gap-4 mobile-xl:grid-cols-2 desktop-s:grid-cols-4"
        >
          {stepKeys.map((key, index) => (
            <li key={key} className="flex flex-col gap-3 rounded-2xl border border-line bg-app p-5">
              <span
                aria-hidden
                className="flex size-8 items-center justify-center rounded-full bg-brand-subtle text-body-s font-bold text-brand-text"
              >
                {index + 1}
              </span>
              <Typography as="h3" size="h6" weight="700">
                {t(`items.${key}.title`)}
              </Typography>
              <Typography as="p" size="body-s" color="text-secondary">
                {t(`items.${key}.text`)}
              </Typography>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
