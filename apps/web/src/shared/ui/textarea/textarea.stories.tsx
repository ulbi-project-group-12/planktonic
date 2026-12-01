import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Textarea } from './textarea';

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

function TextareaSpec() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="States">
        <div className="grid max-w-3xl gap-6 desktop-s:grid-cols-2">
          <Textarea label="Default" placeholder="Tell us about the project…" />
          <Textarea label="Filled" defaultValue={'Multiline text.\nSecond paragraph.'} />
          <Textarea
            label="With hint"
            placeholder="Briefly, 2–3 sentences"
            hint="Hint below the field, 12 px muted"
          />
          <Textarea
            label="Error"
            placeholder="user@example.com"
            status="error"
            message="The text is too short"
          />
          <Textarea
            label="Success"
            defaultValue="Everything is filled in correctly"
            status="success"
            message="Verified"
          />
          <Textarea label="Disabled" placeholder="Unavailable" disabled />
        </div>
      </Card>
      <p className="text-micro text-fg-muted">
        Same geometry as Input: radius 10 · text 14/400 · height follows the content (min-height 96)
        · error/success — colored border and message · disabled — sunken + muted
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — textarea</h3>
        <TextareaSpec />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Textarea',
  component: Textarea,
} satisfies Meta<typeof Textarea>;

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
    label: 'Description',
    placeholder: 'Enter text…',
    hint: '',
    status: 'default',
    message: '',
    disabled: false,
  },
  argTypes: {
    label: { control: 'text' },
    placeholder: { control: 'text' },
    hint: { control: 'text' },
    status: { control: 'select', options: ['default', 'error', 'success'] },
    message: { control: 'text' },
    disabled: { control: 'boolean' },
  },
};
