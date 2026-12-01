import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn } from 'storybook/test';
import { Chip, chipPalettes, type ChipPalette } from './chip';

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

function Row({
  label,
  caption,
  children,
}: {
  label: string;
  caption: string;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[140px_1fr] items-center gap-4 border-t border-line py-3 first:border-t-0 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <div className="text-caption font-bold text-fg-primary">{label}</div>
        <div className="text-[11px] text-fg-muted">{caption}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

const semanticPalettes: ChipPalette[] = ['success', 'warning', 'danger', 'info'];

function ChipSpec() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="Task status">
        <Row label="Statuses" caption="h 24 · radius full">
          <Chip fill="neutral">To do</Chip>
          <Chip dot palette="info">
            In progress
          </Chip>
          <Chip fill="solid" palette="success">
            Done
          </Chip>
          <Chip palette="warning" onRemove={fn()}>
            In review
          </Chip>
        </Row>
      </Card>
      <Card label="Priority">
        <Row label="Low · critical" caption="neutral and critical priorities">
          <Chip fill="neutral">Low</Chip>
          <Chip dot palette="warning">
            Medium
          </Chip>
          <Chip fill="solid" palette="danger">
            Critical
          </Chip>
          <Chip palette="danger" onRemove={fn()}>
            High
          </Chip>
        </Row>
      </Card>
      <Card label="Mention">
        <Row label="Channel · user · task" caption="@user · #channel · task">
          <Chip fill="neutral">#general</Chip>
          <Chip dot palette="brand">
            @maria
          </Chip>
          <Chip fill="solid" palette="brand">
            PL-42
          </Chip>
          <Chip palette="info" onRemove={fn()}>
            @alexandr
          </Chip>
        </Row>
      </Card>
      <Card label="Multi-select">
        <Row label="Values in the field" caption="removable values with a cross">
          <Chip fill="neutral" onRemove={fn()}>
            CI result
          </Chip>
          <Chip dot palette="info" onRemove={fn()}>
            PR opened
          </Chip>
          <Chip fill="neutral">Merge</Chip>
          <Chip palette="brand" onRemove={fn()}>
            Push to main
          </Chip>
        </Row>
      </Card>
      <Card label="Semantics">
        <div className="flex flex-wrap items-center gap-2">
          {semanticPalettes.map((palette) => (
            <Chip key={palette} dot palette={palette}>
              {palette}
            </Chip>
          ))}
          <Chip dot palette="brand">
            brand
          </Chip>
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — chips</h3>
        <ChipSpec />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Chip',
  component: Chip,
} satisfies Meta<typeof Chip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  args: { children: 'Chip' },
  parameters: { layout: 'fullscreen' },
  render: () => (
    <div className="flex flex-col gap-10 bg-app p-8 font-sans">
      <ThemeBlock theme="light" />
      <ThemeBlock theme="dark" />
    </div>
  ),
};

export const Playground: Story = {
  args: {
    children: 'PL-42',
    palette: 'brand',
    fill: 'subtle',
    dot: false,
    onRemove: fn(),
  },
  argTypes: {
    palette: { control: 'select', options: chipPalettes },
    fill: { control: 'select', options: ['neutral', 'subtle', 'solid'] },
    dot: { control: 'boolean' },
  },
};
