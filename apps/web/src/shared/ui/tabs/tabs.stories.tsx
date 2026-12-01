import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn } from 'storybook/test';
import { Hash, AtSign } from 'lucide-react';
import { Tabs, tabVariants, type TabItem } from './tabs';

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

function ControlledTabs(props: {
  tabs: TabItem[];
  initial: string;
  variant?: 'underline' | 'pill';
}) {
  const [value, setValue] = useState(props.initial);
  return (
    <Tabs
      tabs={props.tabs}
      value={value}
      onValueChange={(next) => {
        setValue(next);
      }}
      variant={props.variant}
    />
  );
}

const projectTabs: TabItem[] = [
  { value: 'discussions', label: 'Discussions' },
  { value: 'tasks', label: 'Tasks', count: 12 },
  { value: 'board', label: 'Kanban', count: 3 },
  { value: 'decisions', label: 'Decisions', count: 1 },
  { value: 'archive', label: 'Archive', disabled: true },
];

function TabsWithPanels({ idPrefix }: { idPrefix: string }) {
  const [value, setValue] = useState('tasks');
  const panels = [
    { value: 'tasks', label: 'Tasks', text: 'Channel task list…' },
    { value: 'board', label: 'Kanban', text: 'Kanban board cards…' },
  ];
  return (
    <div className="flex flex-col gap-3">
      <Tabs
        tabs={panels.map((panel) => ({
          value: panel.value,
          label: panel.label,
          panelId: `${idPrefix}-panel-${panel.value}`,
        }))}
        value={value}
        onValueChange={setValue}
      />
      {panels.map((panel) => (
        <div
          key={panel.value}
          id={`${idPrefix}-panel-${panel.value}`}
          role="tabpanel"
          // the panel holds text only — tabIndex keeps it in the focus sequence,
          // aria-label gives it an accessible name (the matching tab's label)
          tabIndex={0}
          aria-label={panel.label}
          hidden={value !== panel.value}
          className="rounded-lg bg-sunken p-4 text-caption text-fg-secondary"
        >
          {panel.text}
        </div>
      ))}
    </div>
  );
}

function TabsSpec({ idPrefix }: { idPrefix: string }) {
  return (
    <div className="flex flex-col gap-6">
      <Card label="Underline — the main style">
        <div className="flex flex-col gap-6">
          <ControlledTabs
            initial="tasks"
            tabs={[
              { value: 'discussions', label: 'Discussions' },
              { value: 'tasks', label: 'Tasks' },
              { value: 'board', label: 'Kanban' },
            ]}
          />
          <ControlledTabs initial="tasks" tabs={projectTabs} />
          <p className="text-[11px] text-fg-muted">
            active: bar 2px brand.primary · hover: fg-primary text
          </p>
        </div>
      </Card>
      <Card label="Pill — segmented filter">
        <div className="flex flex-col gap-6">
          <ControlledTabs
            variant="pill"
            initial="tasks"
            tabs={[
              { value: 'tasks', label: 'Tasks' },
              { value: 'board', label: 'Kanban' },
            ]}
          />
          <ControlledTabs
            variant="pill"
            initial="all"
            tabs={[
              { value: 'all', label: 'All' },
              { value: 'mine', label: 'Mine' },
              { value: 'watching', label: 'Watching' },
            ]}
          />
          <p className="text-[11px] text-fg-muted">pill: surface on sunken · active — shadow</p>
        </div>
      </Card>
      <Card label="Compact — mobile · filters">
        <div className="flex flex-col gap-6">
          <ControlledTabs
            variant="pill"
            initial="week"
            tabs={[
              { value: 'week', label: 'Week' },
              { value: 'month', label: 'Month' },
            ]}
          />
          <ControlledTabs
            initial="channels"
            tabs={[
              { value: 'channels', label: 'channels', icon: <Hash className="size-3.5" /> },
              { value: 'mentions', label: 'mentions', icon: <AtSign className="size-3.5" /> },
              { value: 'tasks', label: 'Tasks', count: 4 },
            ]}
          />
        </div>
      </Card>
      <Card label="Link to panels">
        <div className="flex flex-col gap-6">
          <TabsWithPanels idPrefix={idPrefix} />
          <p className="text-[11px] text-fg-muted">
            the panel is defined on the page: tab.panelId → aria-controls on the tab, the panel has
            the same id · without a panel aria-controls is not rendered (no broken reference)
          </p>
        </div>
      </Card>
    </div>
  );
}

function ThemeBlock({ theme }: { theme: 'light' | 'dark' }) {
  // unique panel-id prefix — the States story renders both theme blocks at once,
  // and the light and dark TabsWithPanels instances would otherwise share panel ids
  const idPrefix = `tabs-${theme}-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  return (
    <div className={theme === 'dark' ? 'dark' : undefined}>
      <div className="rounded-2xl border border-line bg-surface p-6">
        <h2 className="mb-6 text-base font-bold text-fg-primary">
          {theme === 'light' ? 'Light theme' : 'Dark theme'}
        </h2>
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — tabs</h3>
        <TabsSpec idPrefix={idPrefix} />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Tabs',
  component: Tabs,
} satisfies Meta<typeof Tabs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  args: { tabs: projectTabs, value: 'tasks', onValueChange: fn() },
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
    tabs: projectTabs,
    value: 'tasks',
    onValueChange: fn(),
    variant: 'underline',
  },
  argTypes: {
    variant: { control: 'select', options: tabVariants },
    onValueChange: { control: false },
    tabs: { control: false },
  },
};
