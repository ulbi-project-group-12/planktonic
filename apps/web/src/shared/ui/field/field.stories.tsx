import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn } from 'storybook/test';
import { Button } from '@/shared/ui/button';
import { Checkbox } from '@/shared/ui/checkbox';
import { Input } from '@/shared/ui/input';
import { Select, type SelectOption } from '@/shared/ui/select';
import { Textarea } from '@/shared/ui/textarea';
import { Field } from './field';

const roleOptions: SelectOption[] = [
  { value: 'dev', label: 'Development' },
  { value: 'design', label: 'Design' },
  { value: 'manage', label: 'Management' },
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

function FieldSpec({ portalContainer }: { portalContainer: HTMLElement | null }) {
  return (
    <div className="flex flex-col gap-6">
      <Card label="Hint and error">
        <div className="grid max-w-3xl gap-6 desktop-s:grid-cols-2">
          <Field label="Email" hint="We never share your address with third parties">
            <Input type="email" placeholder="user@example.com" />
          </Field>
          <Field label="Email" error="This address is already taken">
            <Input type="email" placeholder="user@example.com" status="error" />
          </Field>
        </div>
      </Card>
      <Card label="Required fields and different controls">
        <div className="grid max-w-3xl gap-6 desktop-s:grid-cols-2">
          <Field label="Name" required>
            <Input required placeholder="What should we call you" />
          </Field>
          <Field label="Focus area" hint="We will show matching templates">
            <Select
              options={roleOptions}
              value={['dev']}
              onValueChange={fn()}
              portalContainer={portalContainer}
            />
          </Field>
          <Field label="I accept the terms" hint="Clicking the label also toggles it">
            <Checkbox aria-label="I accept the terms" />
          </Field>
        </div>
      </Card>
      <p className="text-micro text-fg-muted">
        The label is linked to the field via htmlFor · hint and error — via aria-describedby · the
        error sets aria-invalid · the field id is generated automatically if not set
      </p>
    </div>
  );
}

function ThemeBlock({ theme }: { theme: 'light' | 'dark' }) {
  // The select dropdown portal renders in body — outside the .dark wrapper, so we pass the
  // themed container explicitly so the dropdown inherits the block theme tokens.
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);
  const containerRef = useCallback((node: HTMLDivElement | null) => {
    setPortalContainer(node);
  }, []);

  return (
    <div className={theme === 'dark' ? 'dark' : undefined}>
      <div ref={containerRef} className="rounded-2xl border border-line bg-surface p-6">
        <h2 className="mb-6 text-base font-bold text-fg-primary">
          {theme === 'light' ? 'Light theme' : 'Dark theme'}
        </h2>
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — form field</h3>
        <FieldSpec portalContainer={portalContainer} />
      </div>
    </div>
  );
}

function SignupForm() {
  const [agree, setAgree] = useState(false);
  const [role, setRole] = useState<string[]>([]);

  return (
    <div className="mx-auto w-full max-w-sm rounded-2xl border border-line bg-surface p-6">
      <h3 className="mb-1 text-body-l font-bold text-fg-primary">Sign up</h3>
      <p className="mb-6 text-caption text-fg-secondary">
        An example of Field + Input + Textarea + Select + Checkbox + Button together
      </p>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        <Field label="Name" required>
          <Input required placeholder="What should we call you" autoComplete="name" />
        </Field>
        <Field label="Email" required error="This address is already taken">
          <Input
            required
            type="email"
            placeholder="user@example.com"
            status="error"
            autoComplete="email"
          />
        </Field>
        <Field label="Password" required hint="At least 8 characters">
          <Input required type="password" placeholder="••••••••" autoComplete="new-password" />
        </Field>
        <Field label="About you">
          <Textarea placeholder="A few words about your experience (optional)" />
        </Field>
        <Field label="Focus area">
          <Select
            options={roleOptions}
            value={role}
            onValueChange={setRole}
            placeholder="Select…"
          />
        </Field>
        <Field>
          <Checkbox checked={agree} onCheckedChange={setAgree} label="I accept the terms of use" />
        </Field>
        <Button type="submit" className="mt-2" loading={false}>
          Create account
        </Button>
      </form>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Field',
  component: Field,
} satisfies Meta<typeof Field>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  parameters: { layout: 'fullscreen' },
  args: { label: 'Email', children: <Input /> },
  render: () => (
    <div className="flex flex-col gap-10 bg-app p-8 font-sans">
      <ThemeBlock theme="light" />
      <ThemeBlock theme="dark" />
    </div>
  ),
};

export const Form: Story = {
  // renders the light and dark form itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  parameters: { layout: 'fullscreen' },
  args: { label: 'Email', children: <Input /> },
  render: () => (
    <div className="flex min-h-svh flex-col gap-10 bg-app p-8 font-sans">
      <div>
        <SignupForm />
      </div>
      <div className="dark">
        <SignupForm />
      </div>
    </div>
  ),
};

export const Playground: Story = {
  args: {
    label: 'Email',
    hint: '',
    error: '',
    required: false,
    children: <Input placeholder="user@example.com" />,
  },
  argTypes: {
    label: { control: 'text' },
    hint: { control: 'text' },
    error: { control: 'text' },
    required: { control: 'boolean' },
    children: { control: false },
  },
};
