import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Search } from 'lucide-react';
import { PRODUCT_SLUG } from '@app/config/product';
import { Input, inputStatuses } from './input';

interface SpecRowConfig {
  name: string;
  spec: string;
  cells: {
    default: ReactNode;
    error?: ReactNode;
    success?: ReactNode;
    disabled: ReactNode;
  };
}

const stringRows: SpecRowConfig[] = [
  {
    name: 'Base field',
    spec: 'h 40 · radius 10 · 14/400',
    cells: {
      default: <Input defaultValue={`${PRODUCT_SLUG} HQ`} aria-label="Base field" />,
      error: (
        <Input
          defaultValue={`${PRODUCT_SLUG} HQ!!`}
          status="error"
          message="Invalid characters"
          aria-label="Base field with error"
        />
      ),
      success: (
        <Input
          defaultValue={`${PRODUCT_SLUG} HQ`}
          status="success"
          message="Name is available"
          aria-label="Base field, success"
        />
      ),
      disabled: (
        <Input defaultValue={`${PRODUCT_SLUG} HQ`} disabled aria-label="Base field disabled" />
      ),
    },
  },
  {
    name: 'Placeholder',
    spec: 'muted 14/400',
    cells: {
      default: <Input placeholder="Enter a name" aria-label="Placeholder" />,
      error: (
        <Input
          placeholder="Enter a name"
          status="error"
          message="This field is required"
          aria-label="Placeholder with error"
        />
      ),
      success: (
        <Input
          defaultValue={`${PRODUCT_SLUG} HQ`}
          status="success"
          message="Name is available"
          aria-label="Placeholder, success"
        />
      ),
      disabled: <Input placeholder="Enter a name" disabled aria-label="Placeholder disabled" />,
    },
  },
  {
    name: 'With label and hint',
    spec: 'label 13/700 · hint 12',
    cells: {
      default: (
        <Input
          label="Workspace name"
          hint="3 to 50 characters"
          defaultValue={`${PRODUCT_SLUG} HQ`}
        />
      ),
      error: (
        <Input label="Slug" status="error" message="Slug is already taken" defaultValue="hq" />
      ),
      success: (
        <Input
          label="Slug"
          status="success"
          message="Address is available"
          defaultValue="hq-team"
        />
      ),
      disabled: (
        <Input
          label="Workspace name"
          hint="Only the owner can change this"
          defaultValue={`${PRODUCT_SLUG} HQ`}
          disabled
        />
      ),
    },
  },
  {
    name: 'With icon on the left',
    spec: 'search · 13 px icon',
    cells: {
      default: <Input icon={<Search />} defaultValue="alerts" aria-label="Search" />,
      error: (
        <Input
          icon={<Search />}
          defaultValue="!!!"
          status="error"
          message="Characters not allowed"
          aria-label="Search with error"
        />
      ),
      success: (
        <Input
          icon={<Search />}
          defaultValue="alerts"
          status="success"
          aria-label="Search, success"
        />
      ),
      disabled: (
        <Input icon={<Search />} defaultValue="alerts" disabled aria-label="Search disabled" />
      ),
    },
  },
];

const numberRows: SpecRowConfig[] = [
  {
    name: 'Stepper',
    spec: 'mono 14 · step 1',
    cells: {
      default: <Input type="number" defaultValue={42} aria-label="Stepper" />,
      error: (
        <Input
          type="number"
          defaultValue={999}
          status="error"
          message="Maximum 100"
          aria-label="Stepper with error"
        />
      ),
      success: (
        <Input type="number" defaultValue={42} status="success" aria-label="Stepper, success" />
      ),
      disabled: <Input type="number" defaultValue={42} disabled aria-label="Stepper disabled" />,
    },
  },
  {
    name: 'With suffix',
    spec: 'units on the right',
    cells: {
      default: <Input type="number" defaultValue={10} suffix="days" aria-label="Due date" />,
      error: (
        <Input
          type="number"
          defaultValue={0}
          suffix="days"
          status="error"
          message="Minimum 1 day"
          aria-label="Due date with error"
        />
      ),
      success: (
        <Input
          type="number"
          defaultValue={10}
          suffix="days"
          status="success"
          aria-label="Due date, success"
        />
      ),
      disabled: (
        <Input
          type="number"
          defaultValue={10}
          suffix="days"
          disabled
          aria-label="Due date disabled"
        />
      ),
    },
  },
  {
    name: 'With prefix',
    spec: 'text on the left, for example a domain',
    cells: {
      default: <Input prefix="example.app/" defaultValue="my-team" aria-label="Address" />,
      error: (
        <Input
          prefix="example.app/"
          defaultValue="my team"
          status="error"
          message="Invalid characters"
          aria-label="Address with error"
        />
      ),
      success: (
        <Input
          prefix="example.app/"
          defaultValue="my-team"
          status="success"
          aria-label="Address, success"
        />
      ),
      disabled: (
        <Input
          prefix="example.app/"
          defaultValue="my-team"
          disabled
          aria-label="Address disabled"
        />
      ),
    },
  },
];

const columns: { key: keyof SpecRowConfig['cells']; title: string; caption: string }[] = [
  { key: 'default', title: 'Default', caption: 'white background + border.default' },
  { key: 'error', title: 'Error', caption: 'border $danger + message' },
  { key: 'success', title: 'Success', caption: 'border $success + icon' },
  { key: 'disabled', title: 'Disabled', caption: 'sunken background + muted text' },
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

function SpecTable({ rows }: { rows: SpecRowConfig[] }) {
  return (
    <div>
      <div className="grid grid-cols-[180px_repeat(4,minmax(0,1fr))] items-end gap-x-4 gap-y-2">
        <div />
        {columns.map((column) => (
          <div key={column.key} className="min-w-0">
            <div className="text-micro font-bold text-fg-primary">{column.title}</div>
            <div className="truncate text-[11px] text-fg-muted">{column.caption}</div>
          </div>
        ))}
      </div>
      {rows.map((row) => (
        <div
          key={row.name}
          className="grid grid-cols-[180px_repeat(4,minmax(0,1fr))] items-start gap-x-4 gap-y-2 border-t border-line py-4"
        >
          <div className="min-w-0 pt-2">
            <div className="text-caption font-bold text-fg-primary">{row.name}</div>
            <div className="truncate text-[11px] text-fg-muted">{row.spec}</div>
          </div>
          {columns.map((column) => (
            <div key={column.key} className="min-w-0">
              {row.cells[column.key]}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function InputSpec() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="Text input">
        <SpecTable rows={stringRows} />
      </Card>
      <Card label="Number input">
        <SpecTable rows={numberRows} />
        <p className="mt-6 text-[11px] text-fg-muted">
          On mobile the stepper is hidden — keyboard inputmode: numeric, validation on blur.
          Focus-visible: white background, brand border and a 3 + 6 px ring — we do not darken the
          background, so it is not confused with disabled
        </p>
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — inputs</h3>
        <InputSpec />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Input',
  component: Input,
} satisfies Meta<typeof Input>;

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

/** The prefix and the value read as one address, with a placeholder too. */
export const Prefix: Story = {
  render: () => (
    <div className="flex w-80 flex-col gap-4">
      <Input prefix={`${PRODUCT_SLUG}.app/`} placeholder="my-team" aria-label="Empty address" />
      <Input prefix={`${PRODUCT_SLUG}.app/`} defaultValue="team-name" aria-label="Address" />
    </div>
  ),
};

export const Playground: Story = {
  args: {
    label: 'Workspace name',
    hint: '3 to 50 characters',
    placeholder: 'Enter a name',
    status: 'default',
    message: '',
    disabled: false,
  },
  argTypes: {
    label: { control: 'text' },
    hint: { control: 'text' },
    placeholder: { control: 'text' },
    status: { control: 'select', options: inputStatuses },
    message: { control: 'text' },
    disabled: { control: 'boolean' },
  },
  render: (args) => (
    <div className="w-80">
      <Input {...args} defaultValue={`${PRODUCT_SLUG} HQ`} />
    </div>
  ),
};
