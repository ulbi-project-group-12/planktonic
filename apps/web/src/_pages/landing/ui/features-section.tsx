import {
  Bot,
  CalendarCheck,
  GitPullRequest,
  Kanban,
  ListChecks,
  type LucideIcon,
  MessagesSquare,
} from 'lucide-react';
import { Typography } from '@/shared/ui';
import type { LandingDictionary } from '../config/dictionaries';

type FeatureKey = keyof LandingDictionary['features']['items'];

// The cards' order and icons; the texts come from the dictionary by these keys.
const features: readonly { key: FeatureKey; icon: LucideIcon }[] = [
  { key: 'channels', icon: MessagesSquare },
  { key: 'tasks', icon: ListChecks },
  { key: 'kanban', icon: Kanban },
  { key: 'github', icon: GitPullRequest },
  { key: 'standups', icon: CalendarCheck },
  { key: 'assistant', icon: Bot },
];

/** «Возможности» — six cards with the product's main features from the brief. */
export function FeaturesSection({ t }: Readonly<{ t: LandingDictionary['features'] }>) {
  return (
    <section id="features" className="border-b border-line">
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
        <ul className="grid gap-4 mobile-xl:grid-cols-2 desktop-s:grid-cols-3">
          {features.map((feature) => (
            <li
              key={feature.key}
              className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-5"
            >
              <span
                aria-hidden
                className="flex size-10 items-center justify-center rounded-button bg-brand-subtle text-brand-text"
              >
                <feature.icon className="size-5" />
              </span>
              <Typography as="h3" size="h6" weight="700">
                {t.items[feature.key].title}
              </Typography>
              <Typography as="p" size="body-s" color="text-secondary">
                {t.items[feature.key].text}
              </Typography>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
