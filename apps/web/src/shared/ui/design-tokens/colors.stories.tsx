import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

/** Parses the computed `rgb()` / `rgba()` value into the mockup `#HEX rgb(...)` format. */
function formatColor(css: string | null): string {
  if (!css) return '…';
  const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(css);
  if (!match) return css;

  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  const alpha = match[4] === undefined ? 1 : Number(match[4]);

  const toHex = (value: number) => value.toString(16).padStart(2, '0').toUpperCase();

  const hex = [
    '#',
    toHex(r),
    toHex(g),
    toHex(b),
    alpha < 1 ? toHex(Math.round(alpha * 255)) : '',
  ].join('');
  const rgb =
    alpha < 1
      ? [
          'rgba(',
          String(r),
          ', ',
          String(g),
          ', ',
          String(b),
          ', ',
          String(Math.round(alpha * 100) / 100),
          ')',
        ].join('')
      : ['rgb(', String(r), ', ', String(g), ', ', String(b), ')'].join('');

  return [hex, ' ', rgb].join('');
}

/** Reads the rendered sample element's computed color after mount (depends on the theme). */
function ComputedColorValue({ targetRef }: { targetRef: RefObject<HTMLDivElement | null> }) {
  const [color, setColor] = useState<string | null>(null);

  useEffect(() => {
    const element = targetRef.current;
    if (element) {
      setColor(getComputedStyle(element).getPropertyValue('background-color').trim());
    }
  }, [targetRef]);

  return <>{formatColor(color)}</>;
}

interface SwatchItem {
  /** CSS variable with the raw token, e.g. --brand-primary. */
  cssVar: string;
  /** Mockup token name, e.g. brand/primary. */
  name: string;
  /** Usage description from the mockup. */
  description: string;
}

function Swatch({ item }: { item: SwatchItem }) {
  const ref = useRef<HTMLDivElement>(null);

  return (
    <div className="min-w-0">
      <div
        ref={ref}
        className="h-14 rounded-xl border border-line"
        style={{ background: `var(${item.cssVar})` }}
      />
      <div className="mt-2 truncate text-caption font-bold text-fg-primary">{item.name}</div>
      <div className="mt-0.5 text-micro text-fg-secondary">
        <ComputedColorValue targetRef={ref} />
      </div>
      <div className="mt-0.5 text-micro text-fg-muted">{item.description}</div>
    </div>
  );
}

function Group({ label, items }: { label: string; items: SwatchItem[] }) {
  return (
    <div>
      <div className="text-micro font-medium tracking-wider text-fg-muted uppercase">{label}</div>
      <div className="mt-3 grid grid-cols-2 gap-4 md:grid-cols-4">
        {items.map((item) => (
          <Swatch key={item.name} item={item} />
        ))}
      </div>
    </div>
  );
}

interface Section {
  title: string;
  groups: { label: string; items: SwatchItem[] }[];
}

const sections: Section[] = [
  {
    title: 'Brand — accent',
    groups: [
      {
        label: 'BRAND — BUTTONS, LINKS, ACTIVE CHANNEL',
        items: [
          {
            cssVar: '--brand-primary',
            name: 'brand/primary',
            description: 'buttons, links, active channel',
          },
          { cssVar: '--brand-hover', name: 'brand/hover', description: 'hover on the accent' },
          { cssVar: '--brand-active', name: 'brand/active', description: 'pressed state' },
          {
            cssVar: '--brand-subtle',
            name: 'brand/subtle',
            description: 'selected item background, badges',
          },
        ],
      },
    ],
  },
  {
    title: 'Focus rings',
    groups: [
      {
        label: 'OPAQUE, CONTRAST ≥ 3:1 AGAINST THE BACKGROUND (WCAG 1.4.11)',
        items: [
          {
            cssVar: '--brand-ring',
            name: 'brand/ring',
            description: 'atom focus ring; solid buttons have paired -fill-ring variants',
          },
          {
            cssVar: '--success-ring',
            name: 'success/ring',
            description: 'focus of success fields and buttons',
          },
          {
            cssVar: '--warning-ring',
            name: 'warning/ring',
            description: 'focus of warning buttons',
          },
          {
            cssVar: '--danger-ring',
            name: 'danger/ring',
            description: 'focus of error fields and buttons',
          },
          { cssVar: '--info-ring', name: 'info/ring', description: 'focus of info buttons' },
        ],
      },
    ],
  },
  {
    title: 'Neutral — backgrounds, text, borders',
    groups: [
      {
        label: 'BACKGROUNDS AND SURFACES',
        items: [
          { cssVar: '--bg-app', name: 'bg/app', description: 'app background' },
          { cssVar: '--bg-surface', name: 'bg/surface', description: 'sidebars, panels, cards' },
          {
            cssVar: '--bg-sunken',
            name: 'bg/sunken',
            description: 'input, nested areas, hover rows',
          },
          { cssVar: '--bg-overlay', name: 'bg/overlay', description: 'modal backdrop' },
          {
            cssVar: '--bg-autofill',
            name: 'bg/autofill',
            description: 'field fill when the browser autofills (full field width)',
          },
          {
            cssVar: '--border-default',
            name: 'border/default',
            description: 'dividers, cards',
          },
          {
            cssVar: '--border-strong',
            name: 'border/strong',
            description: 'accent dividers, DnD zones',
          },
          {
            cssVar: '--border-input',
            name: 'border/input',
            description:
              'field borders (Input, Select, Checkbox) — contrast ≥ 3:1 against the background (WCAG 1.4.11)',
          },
        ],
      },
      {
        label: 'TEXT',
        items: [
          { cssVar: '--text-primary', name: 'text/primary', description: 'primary text' },
          {
            cssVar: '--text-secondary',
            name: 'text/secondary',
            description: 'metadata, secondary text',
          },
          {
            cssVar: '--text-muted',
            name: 'text/muted',
            description: 'time, placeholders, offline',
          },
          {
            cssVar: '--on-brand',
            name: 'text/on-accent',
            description: 'text on an accent background',
          },
        ],
      },
    ],
  },
];

const semanticStatuses: { name: string; usage: string; cssPrefix: string }[] = [
  { name: 'success', usage: '"Done", delivered, online', cssPrefix: '--success' },
  { name: 'warning', usage: 'deadline close, "In review"', cssPrefix: '--warning' },
  { name: 'danger', usage: 'errors, deletion, blocking', cssPrefix: '--danger' },
  { name: 'info', usage: 'mentions, notifications', cssPrefix: '--info' },
];

const semanticStates: { label: string; suffix: string }[] = [
  { label: 'BASE', suffix: '' },
  { label: 'HOVER', suffix: '-hover' },
  { label: 'ACTIVE', suffix: '-active' },
  { label: 'SUBTLE', suffix: '-subtle' },
];

function SemanticRow({ status }: { status: (typeof semanticStatuses)[number] }) {
  return (
    <div className="grid grid-cols-[180px_1fr] items-start gap-6">
      <div className="min-w-0">
        <div className="text-caption font-bold text-fg-primary">{status.name}</div>
        <div className="mt-0.5 text-micro text-fg-muted">{status.usage}</div>
      </div>
      <div className="grid grid-cols-4 gap-4">
        {semanticStates.map((state) => {
          const cssVar = `${status.cssPrefix}${state.suffix}`;
          return <SemanticSwatch key={state.label} cssVar={cssVar} label={state.label} />;
        })}
      </div>
    </div>
  );
}

function SemanticSwatch({ cssVar, label }: { cssVar: string; label: string }) {
  const ref = useRef<HTMLDivElement>(null);

  return (
    <div className="min-w-0">
      <div
        ref={ref}
        className="h-10 rounded-lg border border-line"
        style={{ background: `var(${cssVar})` }}
      />
      <div className="mt-1.5 text-[10px] font-medium tracking-wider text-fg-muted">{label}</div>
      <div className="text-micro text-fg-secondary">
        <ComputedColorValue targetRef={ref} />
      </div>
    </div>
  );
}

function ThemePalette({ theme }: { theme: 'light' | 'dark' }) {
  return (
    <div className={theme === 'dark' ? 'dark' : undefined}>
      <div className="rounded-2xl border border-line bg-surface p-6">
        <h2 className="mb-8 text-base font-bold text-fg-primary">
          {theme === 'light' ? 'Light theme' : 'Dark theme'}
        </h2>

        <div className="flex flex-col gap-10">
          {sections.map((section) => (
            <section key={section.title}>
              <h3 className="mb-4 text-body-l font-bold text-fg-primary">{section.title}</h3>
              <div className="flex flex-col gap-8 rounded-xl border border-line bg-app p-6">
                {section.groups.map((group) => (
                  <Group key={group.label} label={group.label} items={group.items} />
                ))}
              </div>
            </section>
          ))}

          <section>
            <h3 className="mb-4 text-body-l font-bold text-fg-primary">
              Semantic — a color and its states
            </h3>
            <div className="flex flex-col gap-8 rounded-xl border border-line bg-app p-6">
              <div className="text-micro font-medium tracking-wider text-fg-muted uppercase">
                BASE — HOVER — ACTIVE — SUBTLE
              </div>
              {semanticStatuses.map((status) => (
                <SemanticRow key={status.name} status={status} />
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

export default {
  title: 'shared/Design Tokens/Colors',
  parameters: { layout: 'fullscreen' },
};

export const Palette = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  render: () => (
    <div className="flex flex-col gap-10 bg-app p-8 font-sans">
      <ThemePalette theme="light" />
      <ThemePalette theme="dark" />
    </div>
  ),
};
