import { useCallback, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn } from 'storybook/test';
import { Select, type SelectOption } from './select';

const roleOptions: SelectOption[] = [
  { value: 'all', label: 'All members' },
  { value: 'owner', label: 'Owner and admins' },
  { value: 'only-owner', label: 'Owners only' },
];

const channelOptions: SelectOption[] = [
  { value: 'general', label: '# general' },
  { value: 'alerts', label: '# alerts-github' },
  { value: 'design', label: '# design' },
  { value: 'standup', label: '# standup' },
  { value: 'random', label: '# random' },
  { value: 'dev', label: '# development' },
  { value: 'product', label: '# product' },
  { value: 'qa', label: '# qa' },
  { value: 'hr', label: '# people' },
  { value: 'marketing', label: '# marketing' },
  { value: 'sales', label: '# sales' },
  { value: 'support', label: '# support' },
  { value: 'legal', label: '# legal' },
  { value: 'finance', label: '# finance' },
  { value: 'offtop', label: '# off-topic' },
  { value: 'events', label: '# events' },
];

const eventOptions: SelectOption[] = [
  { value: 'pr', label: 'PR opened' },
  { value: 'review', label: 'Review requested' },
  { value: 'ci', label: 'CI result' },
  { value: 'merge', label: 'Merge' },
  { value: 'push', label: 'Push to main' },
];

function ControlledSelect(props: {
  options: SelectOption[];
  initial: string[];
  multiple?: boolean;
  chipsWrap?: boolean;
  searchable?: boolean;
  placeholder?: string;
  portalContainer?: HTMLElement | null;
}) {
  const [value, setValue] = useState<string[]>(props.initial);
  return (
    <Select
      options={props.options}
      value={value}
      onValueChange={(next) => {
        setValue(next);
      }}
      multiple={props.multiple}
      chipsWrap={props.chipsWrap}
      searchable={props.searchable}
      placeholder={props.placeholder ?? 'Select…'}
      portalContainer={props.portalContainer}
    />
  );
}

function ThemeBlock({ theme }: { theme: 'light' | 'dark' }) {
  // The dropdown portal renders in body — outside the .dark wrapper, so we pass the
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — selects</h3>
        <div className="flex flex-col gap-6">
          <div className="rounded-xl border border-line bg-app p-6">
            <div className="mb-6 text-micro font-medium tracking-wider text-fg-muted uppercase">
              Single select
            </div>
            <div className="grid max-w-2xl grid-cols-2 gap-6">
              <div className="flex flex-col gap-2">
                <span className="text-[11px] text-fg-muted">Closed / default</span>
                <ControlledSelect
                  options={roleOptions}
                  initial={['owner']}
                  placeholder="Owner and admins"
                  portalContainer={portalContainer}
                />
              </div>
              <div className="flex flex-col gap-2">
                <span className="text-[11px] text-fg-muted">Empty — placeholder</span>
                <ControlledSelect
                  options={roleOptions}
                  initial={[]}
                  placeholder="Select a channel"
                  portalContainer={portalContainer}
                />
              </div>
            </div>
          </div>
          <div className="rounded-xl border border-line bg-app p-6">
            <div className="mb-6 text-micro font-medium tracking-wider text-fg-muted uppercase">
              Long list — search and scroll
            </div>
            <div className="max-w-sm">
              <ControlledSelect
                options={channelOptions}
                initial={['general']}
                searchable
                placeholder="Select a channel"
                portalContainer={portalContainer}
              />
            </div>
          </div>
          <div className="rounded-xl border border-line bg-app p-6">
            <div className="mb-6 text-micro font-medium tracking-wider text-fg-muted uppercase">
              Multi-select — chips, checkboxes, counter
            </div>
            <div className="max-w-sm">
              <ControlledSelect
                options={eventOptions}
                initial={['pr', 'review']}
                multiple
                placeholder="Select events"
                portalContainer={portalContainer}
              />
            </div>
            <p className="mt-4 text-[11px] text-fg-muted">
              chips are removed with the cross · the dropdown stays open on select
            </p>
          </div>
          <div className="rounded-xl border border-line bg-app p-6">
            <div className="mb-6 text-micro font-medium tracking-wider text-fg-muted uppercase">
              Multi-select — chip overflow
            </div>
            <div className="grid max-w-3xl gap-6 desktop-s:grid-cols-2">
              <div className="flex flex-col gap-2">
                <span className="text-[11px] text-fg-muted">
                  default — one line, ellipsis when space runs out
                </span>
                <div className="max-w-[240px]">
                  <ControlledSelect
                    options={eventOptions}
                    initial={['pr', 'review', 'merge']}
                    multiple
                    placeholder="Select events"
                    portalContainer={portalContainer}
                  />
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <span className="text-[11px] text-fg-muted">
                  chipsWrap — wraps onto lines, the field grows in height
                </span>
                <div className="max-w-[240px]">
                  <ControlledSelect
                    options={eventOptions}
                    initial={['pr', 'review', 'merge']}
                    multiple
                    chipsWrap
                    placeholder="Select events"
                    portalContainer={portalContainer}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Select',
  component: Select,
} satisfies Meta<typeof Select>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  args: { options: roleOptions, value: ['owner'], onValueChange: fn() },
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
    options: roleOptions,
    value: ['owner'],
    onValueChange: fn(),
    multiple: false,
    chipsWrap: false,
    searchable: false,
    disabled: false,
    placeholder: 'Select…',
  },
  argTypes: {
    multiple: { control: 'boolean' },
    chipsWrap: { control: 'boolean' },
    searchable: { control: 'boolean' },
    disabled: { control: 'boolean' },
    placeholder: { control: 'text' },
    options: { control: false },
    onValueChange: { control: false },
    value: { control: false },
  },
};
