import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Switch } from './switch';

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

function SwitchSpec() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="States">
        <div className="grid grid-cols-2 gap-x-8 gap-y-4 md:grid-cols-4">
          <Switch label="Off" />
          <Switch defaultChecked label="On" />
          <Switch disabled label="Disabled" />
          <Switch defaultChecked disabled label="On · disabled" />
        </div>
      </Card>
      <Card label="No label — with aria-label">
        <div className="flex items-center gap-8">
          <Switch aria-label="Notifications" />
          <Switch defaultChecked aria-label="Notifications" />
        </div>
      </Card>
      <p className="text-[11px] text-fg-muted">
        Track 40 × 24 · knob 20, inset 2 · on — brand with no border, off — bg/sunken +
        border/default · focus — brand/ring ring · disabled — opacity 45%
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — switches</h3>
        <SwitchSpec />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Switch',
  component: Switch,
} satisfies Meta<typeof Switch>;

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
    label: 'Notifications',
    disabled: false,
  },
  argTypes: {
    defaultChecked: { control: 'boolean' },
    disabled: { control: 'boolean' },
  },
};
