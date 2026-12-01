import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Checkbox } from './checkbox';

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

function CheckboxSpec() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="States">
        <div className="grid grid-cols-2 gap-x-8 gap-y-4 md:grid-cols-4">
          <Checkbox label="Default" />
          <Checkbox defaultChecked label="Checked" />
          <Checkbox disabled label="Disabled" />
          <Checkbox defaultChecked disabled label="Checked · disabled" />
        </div>
      </Card>
      <Card label="No label — with aria-label">
        <div className="flex items-center gap-8">
          <Checkbox aria-label="I accept the terms" />
          <Checkbox defaultChecked aria-label="I accept the terms" />
        </div>
      </Card>
      <p className="text-[11px] text-fg-muted">
        Box 20 × 20 · radius/s 4 · mark — Check 14 on brand · focus — brand/ring ring · disabled —
        opacity 45%
      </p>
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — checkboxes</h3>
        <CheckboxSpec />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Checkbox',
  component: Checkbox,
} satisfies Meta<typeof Checkbox>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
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
    defaultChecked: false,
    label: 'I accept the terms',
    disabled: false,
  },
  argTypes: {
    defaultChecked: { control: 'boolean' },
    disabled: { control: 'boolean' },
  },
};
