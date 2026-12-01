import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Alert, alertPalettes, type AlertPalette } from './alert';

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

const rows: { palette: AlertPalette; title: string; description?: string; action?: string }[] = [
  {
    palette: 'success',
    title: 'Task created',
    description: 'PL-42 in the "To do" column',
    action: 'Open PL-42',
  },
  {
    palette: 'warning',
    title: 'Due tomorrow',
    description: 'PL-22 is due by 18:00',
    action: 'Move deadline',
  },
  {
    palette: 'danger',
    title: 'Not sent',
    description: 'Check your network connection',
    action: 'Retry',
  },
  {
    palette: 'info',
    title: 'PR awaits review',
    description: 'fix/auth-refresh opened 2 hours ago',
    action: 'Go to PR',
  },
];

function AlertSpec() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="Basic — icon + title">
        <div className="flex flex-col gap-4">
          {rows.map((row) => (
            <Alert key={row.palette} palette={row.palette} title={row.title} />
          ))}
        </div>
      </Card>
      <Card label="With description and action — row states from the design">
        <div className="flex flex-col gap-4">
          {rows.map((row) => (
            <Alert
              key={row.palette}
              palette={row.palette}
              title={row.title}
              description={row.description}
              action={{ label: row.action ?? '' }}
            />
          ))}
        </div>
      </Card>
      <Card label="Dismissible — close button on the right">
        <div className="flex flex-col gap-4">
          {rows.map((row) => (
            <Alert key={row.palette} palette={row.palette} title={row.title} closable />
          ))}
        </div>
      </Card>
      <p className="text-[11px] text-fg-muted">
        fill: {'{pal}'}.subtle · border and title in the palette color · description — fg.secondary
        · action — a link in the palette color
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — alerts</h3>
        <AlertSpec />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Alert',
  component: Alert,
} satisfies Meta<typeof Alert>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  args: { title: '', description: '' },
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
    palette: 'success',
    title: 'Task created',
    description: 'PL-42 in the "To do" column',
    action: { label: 'Open PL-42' },
    closable: false,
  },
  argTypes: {
    palette: { control: 'select', options: alertPalettes },
    closable: { control: 'boolean' },
  },
};
