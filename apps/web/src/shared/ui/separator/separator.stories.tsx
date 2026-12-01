import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Separator, separatorTones } from './separator';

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

function Row({ name, note, children }: { name: string; note: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[180px_1fr] items-center gap-4">
      <div>
        <div className="text-body-s font-bold text-fg-primary">{name}</div>
        <div className="text-caption text-fg-muted">{note}</div>
      </div>
      {children}
    </div>
  );
}

function HorizontalSpec() {
  return (
    <Card label="Separator · horizontal">
      <div className="flex flex-col gap-6">
        <Row name="Default" note="border.default · 1px">
          <Separator />
        </Row>
        <Row name="Strong" note="border.strong · 1px">
          <Separator tone="strong" />
        </Row>
        <Row name="Thick" note="border.default · 2px">
          <Separator tone="thick" />
        </Row>
        <Row name="Brand" note="brand.primary · 2px">
          <Separator tone="brand" />
        </Row>
      </div>
    </Card>
  );
}

function LabeledSpec() {
  return (
    <Card label="Separator · with label">
      <div className="flex flex-col gap-6">
        <Row name="Centered text" note="“or” between the halves">
          <Separator>or</Separator>
        </Row>
        <Row name="Date in the feed" note="message grouping">
          <Separator>November 12</Separator>
        </Row>
        <Row name="Section" note="uppercase">
          <Separator section>New</Separator>
        </Row>
      </div>
    </Card>
  );
}

function SeparatorSpec() {
  return (
    <div className="flex flex-col gap-6">
      <HorizontalSpec />
      <LabeledSpec />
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — separator</h3>
        <SeparatorSpec />
        <p className="mt-6 text-[11px] text-fg-muted">Horizontal, with label, shades</p>
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Separator',
  component: Separator,
} satisfies Meta<typeof Separator>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  args: {},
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
    tone: 'default',
    children: 'or',
    section: false,
    className: 'w-72',
  },
  argTypes: {
    tone: { control: 'select', options: separatorTones },
    children: { control: 'text' },
    section: { control: 'boolean' },
    className: { control: 'text' },
  },
};
