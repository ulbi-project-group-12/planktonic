import {
  Bot,
  CalendarCheck,
  GitPullRequest,
  Kanban,
  ListChecks,
  type LucideIcon,
  MessageCircle,
  MessagesSquare,
  MessageSquareReply,
  PenLine,
  SendHorizontal,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { useId } from 'react';
import { cn } from '@/shared/lib';
import { Chip, Typography } from '@/shared/ui';
import { useTranslations } from 'next-intl';

// The cards' order and icons; the texts come from the dictionary by these keys.
/** What works on prod today. */
const liveFeatures = [
  { key: 'channels', icon: MessagesSquare },
  { key: 'direct', icon: MessageCircle },
  { key: 'realtime', icon: Zap },
  { key: 'formatting', icon: PenLine },
  { key: 'delivery', icon: SendHorizontal },
  { key: 'security', icon: ShieldCheck },
] as const satisfies readonly { key: string; icon: LucideIcon }[];

/** The brief's features still on the roadmap: each card carries a "Soon" mark. */
const soonFeatures = [
  { key: 'threads', icon: MessageSquareReply },
  { key: 'tasks', icon: ListChecks },
  { key: 'kanban', icon: Kanban },
  { key: 'github', icon: GitPullRequest },
  { key: 'standups', icon: CalendarCheck },
  { key: 'assistant', icon: Bot },
] as const satisfies readonly { key: string; icon: LucideIcon }[];

function FeatureGroup({
  group,
  features,
}: Readonly<{ group: 'live' | 'soon'; features: typeof liveFeatures | typeof soonFeatures }>) {
  const t = useTranslations('landing.features');
  const headingId = useId();
  const soon = group === 'soon';
  return (
    <div className="flex flex-col gap-4">
      <Typography id={headingId} as="h3" size="h5" weight="700">
        {t(`${group}.title`)}
      </Typography>
      <ul
        aria-labelledby={headingId}
        className="grid gap-4 mobile-xl:grid-cols-2 desktop-s:grid-cols-3"
      >
        {features.map((feature) => (
          <li
            key={feature.key}
            className={cn(
              'flex flex-col gap-3 rounded-2xl border border-line p-5',
              soon ? 'border-dashed bg-app' : 'bg-surface',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                aria-hidden
                className={cn(
                  'flex size-10 items-center justify-center rounded-button',
                  soon ? 'bg-sunken text-fg-secondary' : 'bg-brand-subtle text-brand-text',
                )}
              >
                <feature.icon className="size-5" />
              </span>
              {soon ? <Chip fill="neutral">{t('soon.badge')}</Chip> : null}
            </div>
            <Typography as="h4" size="h6" weight="700">
              {t(`items.${feature.key}.title`)}
            </Typography>
            <Typography as="p" size="body-s" color="text-secondary">
              {t(`items.${feature.key}.text`)}
            </Typography>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** "Features" — what works today, then what is coming: the page never sells the roadmap as live. */
export function FeaturesSection() {
  const t = useTranslations('landing.features');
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
            {t('title')}
          </Typography>
          <Typography as="p" size="body-l" color="text-secondary" className="max-w-2xl">
            {t('lead')}
          </Typography>
        </div>
        <FeatureGroup group="live" features={liveFeatures} />
        <FeatureGroup group="soon" features={soonFeatures} />
      </div>
    </section>
  );
}
