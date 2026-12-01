import type { ReactNode } from 'react';
import {
  Typography,
  typographyColors,
  typographySizes,
  typographyWeights,
  type TypographySize,
  type TypographyWeight,
} from './typography';

const weights: { weight: TypographyWeight; description: string }[] = [
  {
    weight: '200',
    description: '200 ExtraLight — decorative accents, large numbers, empty states',
  },
  {
    weight: '400',
    description: '400 Regular — all UI and messages, the main weight',
  },
  {
    weight: '700',
    description: '700 Bold — h1–h6 headings, message authors, key figures',
  },
];

const headings: {
  meta: string;
  size: TypographySize;
  tracking: string;
  sample: string;
}[] = [
  {
    meta: 'h1 — 40/48 → 28/36 — −0.02em',
    size: 'h1',
    tracking: 'tracking-[-0.02em]',
    sample: 'Heading h1',
  },
  {
    meta: 'h2 — 32/40 → 24/32 — −0.015em',
    size: 'h2',
    tracking: 'tracking-[-0.015em]',
    sample: 'Heading h2',
  },
  {
    meta: 'h3 — 28/36 → 20/28 — −0.01em',
    size: 'h3',
    tracking: 'tracking-[-0.01em]',
    sample: 'Heading h3',
  },
  {
    meta: 'h4 — 24/32 → 18/26 — −0.005em',
    size: 'h4',
    tracking: 'tracking-[-0.005em]',
    sample: 'Heading h4',
  },
  {
    meta: 'h5 — 20/28 → 16/24 — 0',
    size: 'h5',
    tracking: 'tracking-normal',
    sample: 'Heading h5',
  },
  {
    meta: 'h6 — 16/24 → 14/20 — 0.01em',
    size: 'h6',
    tracking: 'tracking-[0.01em]',
    sample: 'Heading h6',
  },
];

const bodyTexts: {
  meta: string;
  size: TypographySize;
  tracking: string;
  sample: string;
}[] = [
  {
    meta: 'text/xs — 12/16 — 0.01em',
    size: 'caption',
    tracking: 'tracking-[0.01em]',
    sample: '12:48 — message edited — changed by you',
  },
  {
    meta: 'text/s — 14/20 — 0',
    size: 'body-s',
    tracking: 'tracking-normal',
    sample: 'Main UI and message text. Reaction 👍 3 — thread "Deploy is failing"',
  },
  {
    meta: 'text/m — 16/24 (22 mob)',
    size: 'body',
    tracking: 'tracking-normal',
    sample:
      'Task description, input field, description paragraphs. Check PL-42 — its status was updated.',
  },
  {
    meta: 'text/l — 18/26 (24 mob)',
    size: 'body-l',
    tracking: 'tracking-normal',
    sample: 'Lead paragraphs and task card descriptions. We use pnpm dlx prisma migrate dev',
  },
  {
    meta: 'text/xl — 20/28',
    size: 'body-xl',
    tracking: 'tracking-normal',
    sample: 'Large descriptions and empty states: "Channel messages will appear here."',
  },
];

function Card({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-app p-6">
      <div className="mb-6 text-micro font-medium tracking-wider text-fg-muted uppercase">
        {label}
      </div>
      {children}
    </div>
  );
}

function SpecRow({ meta, children }: { meta: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[280px_1fr] items-baseline gap-6 border-t border-line py-4 first:border-t-0 first:pt-0 last:pb-0">
      <div className="text-micro whitespace-nowrap text-fg-muted">{meta}</div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function TypeScale() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="Font weights">
        <div className="grid grid-cols-1 gap-8 md:grid-cols-3">
          {weights.map((item) => (
            <div key={item.weight} className="min-w-0">
              <Typography as="div" size="h1" weight={item.weight} color="text-muted">
                Aa
              </Typography>
              <Typography as="p" size="body-l" weight={item.weight} className="mt-2">
                Discussions, tasks and code — in one place
              </Typography>
              <p className="mt-2 text-micro text-fg-muted">{item.description}</p>
            </div>
          ))}
        </div>
      </Card>

      <Card label="Headings — always 700 — desktop → mobile from 1023px">
        <div className="flex flex-col">
          {headings.map((item) => (
            <SpecRow key={item.meta} meta={item.meta}>
              <Typography as="div" size={item.size} weight="700" className={item.tracking}>
                {item.sample}
              </Typography>
            </SpecRow>
          ))}
        </div>
      </Card>

      <Card label="Text — xs → xl">
        <div className="flex flex-col">
          {bodyTexts.map((item) => (
            <SpecRow key={item.meta} meta={item.meta}>
              <Typography as="p" size={item.size} className={item.tracking}>
                {item.sample}
              </Typography>
            </SpecRow>
          ))}
        </div>
      </Card>
    </div>
  );
}

function ThemeBlock({ theme }: { theme: 'light' | 'dark' }) {
  return (
    <div className={theme === 'dark' ? 'dark' : undefined}>
      <div className="rounded-2xl border border-line bg-surface p-6">
        <h2 className="mb-6 text-base font-bold text-fg-primary">
          {theme === 'light' ? 'Light theme' : 'Dark theme'}
        </h2>
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">
          Typography — Onest (200 / 400 / 700)
        </h3>
        <TypeScale />
      </div>
    </div>
  );
}

export default {
  title: 'shared/Atoms/Typography',
  component: Typography,
};

export const TypeScaleStory = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  name: 'Type Scale',
  parameters: { layout: 'fullscreen' },
  render: () => (
    <div className="flex flex-col gap-10 bg-app p-8 font-sans">
      <ThemeBlock theme="light" />
      <ThemeBlock theme="dark" />
    </div>
  ),
};

export const Playground = {
  args: {
    children: 'Plankton — the base of the food chain',
    size: 'caption',
    color: 'text-primary',
    weight: '400',
  },
  argTypes: {
    size: { control: 'select', options: typographySizes },
    color: { control: 'select', options: typographyColors },
    weight: { control: 'select', options: typographyWeights },
  },
};
