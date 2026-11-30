import { Typography } from '@/shared/ui';
import type { LandingDictionary } from '../config/dictionaries';

// The scenario's order; the texts come from the dictionary by these keys.
const stepKeys = [
  'discuss',
  'create',
  'take',
  'pullRequest',
  'result',
] as const satisfies readonly (keyof LandingDictionary['steps']['items'])[];

/**
 * «Как это работает» — the main scenario from the product brief in five steps:
 * discuss → create → take → PR → result.
 */
export function StepsSection({ t }: Readonly<{ t: LandingDictionary['steps'] }>) {
  return (
    <section id="how" className="border-b border-line bg-surface">
      <div className="mx-auto flex max-w-6xl flex-col gap-10 px-4 py-12 desktop-s:px-6 desktop-s:py-20">
        <div className="flex flex-col gap-3">
          <Typography
            as="h2"
            size="h4"
            weight="700"
            className="tracking-[-0.015em] desktop-s:text-h2"
          >
            {t.title}
          </Typography>
          <Typography as="p" size="body-l" color="text-secondary" className="max-w-2xl">
            {t.lead}
          </Typography>
        </div>
        <ol className="grid gap-4 mobile-xl:grid-cols-2 desktop-s:grid-cols-3 desktop-l:grid-cols-5">
          {stepKeys.map((key, index) => (
            <li key={key} className="flex flex-col gap-3 rounded-2xl border border-line bg-app p-5">
              <span
                aria-hidden
                className="flex size-8 items-center justify-center rounded-full bg-brand-subtle text-body-s font-bold text-brand-text"
              >
                {index + 1}
              </span>
              <Typography as="h3" size="h6" weight="700">
                {t.items[key].title}
              </Typography>
              <Typography as="p" size="body-s" color="text-secondary">
                {t.items[key].text}
              </Typography>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
