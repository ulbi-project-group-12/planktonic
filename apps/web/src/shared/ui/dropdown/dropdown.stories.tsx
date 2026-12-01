import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn } from 'storybook/test';
import { CornerUpLeft, Plus, Star, AtSign, Link2, Copy, Trash2, Pencil, Pin } from 'lucide-react';
import { Button } from '@/shared/ui/button';
import {
  Dropdown,
  DropdownCheckboxItem,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownSeparator,
  DropdownSub,
  DropdownSubContent,
  DropdownSubTrigger,
  DropdownTrigger,
} from './dropdown';

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="ml-auto rounded border border-line bg-sunken px-1 py-px font-mono text-[10px] text-fg-secondary">
      {children}
    </kbd>
  );
}

function Card({
  label,
  caption,
  children,
}: {
  label: string;
  caption: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-line bg-app p-6">
      <div className="mb-2 text-micro font-medium tracking-wider text-fg-muted uppercase">
        {label}
      </div>
      <div className="mb-6 text-[11px] text-fg-muted">{caption}</div>
      {children}
    </div>
  );
}

function MenuDemo({
  children,
  label = 'Menu',
  portalContainer,
}: {
  children: ReactNode;
  label?: string;
  portalContainer?: HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dropdown open={open} onOpenChange={setOpen}>
      <DropdownTrigger>
        <Button size="s" variant="secondary">
          {label}
        </Button>
      </DropdownTrigger>
      <DropdownContent portalContainer={portalContainer}>{children}</DropdownContent>
    </Dropdown>
  );
}

function SortDemo({ portalContainer }: { portalContainer?: HTMLElement | null }) {
  const [order, setOrder] = useState<'new' | 'old'>('new');
  return (
    <MenuDemo label="Sort" portalContainer={portalContainer}>
      <DropdownLabel>Sort</DropdownLabel>
      <DropdownCheckboxItem
        checked={order === 'new'}
        onSelect={() => {
          setOrder('new');
        }}
      >
        Newest first
      </DropdownCheckboxItem>
      <DropdownCheckboxItem
        checked={order === 'old'}
        onSelect={() => {
          setOrder('old');
        }}
      >
        Oldest first
      </DropdownCheckboxItem>
    </MenuDemo>
  );
}

function SubmenuDemo({ portalContainer }: { portalContainer?: HTMLElement | null }) {
  return (
    <MenuDemo label="Actions" portalContainer={portalContainer}>
      <DropdownItem>
        <Pencil className="size-3.5 text-fg-muted" />
        Edit
      </DropdownItem>
      <DropdownSub>
        <DropdownSubTrigger>Move</DropdownSubTrigger>
        <DropdownSubContent portalContainer={portalContainer}>
          <DropdownLabel>Move to</DropdownLabel>
          <DropdownItem onSelect={fn()}>Tasks</DropdownItem>
          <DropdownItem onSelect={fn()}>Kanban</DropdownItem>
          <DropdownItem onSelect={fn()}>Decisions</DropdownItem>
        </DropdownSubContent>
      </DropdownSub>
      <DropdownSeparator />
      <DropdownItem danger>
        <Trash2 className="size-3.5" />
        Delete
      </DropdownItem>
    </MenuDemo>
  );
}

function DropdownSpec({ portalContainer }: { portalContainer?: HTMLElement | null }) {
  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <Card label="Basic" caption="message menu · radius 10 · item 28">
          <MenuDemo portalContainer={portalContainer}>
            <DropdownItem>Reply in thread</DropdownItem>
            <DropdownItem>Create task</DropdownItem>
            <DropdownItem>Pin</DropdownItem>
            <DropdownItem>Copy link</DropdownItem>
          </MenuDemo>
        </Card>
        <Card label="With icons" caption="icon slots 11px">
          <MenuDemo portalContainer={portalContainer}>
            <DropdownItem>
              <CornerUpLeft className="size-3.5 text-fg-muted" />
              Reply
            </DropdownItem>
            <DropdownItem>
              <Plus className="size-3.5 text-fg-muted" />
              Create task
            </DropdownItem>
            <DropdownItem>
              <Star className="size-3.5 text-fg-muted" />
              Add to favorites
            </DropdownItem>
            <DropdownItem>
              <AtSign className="size-3.5 text-fg-muted" />
              Mention
            </DropdownItem>
          </MenuDemo>
        </Card>
        <Card label="With hotkeys" caption="kbd on the right">
          <MenuDemo portalContainer={portalContainer}>
            <DropdownItem>
              Edit
              <Kbd>E</Kbd>
            </DropdownItem>
            <DropdownItem>
              Reply
              <Kbd>R</Kbd>
            </DropdownItem>
            <DropdownItem>
              Pin
              <Kbd>P</Kbd>
            </DropdownItem>
          </MenuDemo>
        </Card>
        <Card label="Danger" caption="delete at the bottom">
          <MenuDemo portalContainer={portalContainer}>
            <DropdownItem>
              <Copy className="size-3.5 text-fg-muted" />
              Copy text
            </DropdownItem>
            <DropdownSeparator />
            <DropdownItem danger>
              <Trash2 className="size-3.5" />
              Delete message
            </DropdownItem>
          </MenuDemo>
        </Card>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card label="States — selection" caption="selected · off · label">
          <SortDemo portalContainer={portalContainer} />
        </Card>
        <Card label="States — submenu and disabled" caption="submenu opens to the right">
          <SubmenuDemo portalContainer={portalContainer} />
        </Card>
      </div>
      <p className="text-[11px] text-fg-muted">
        radius 10 · item 28 · hover bg.sunken · shadow-elevation-1 · z/menu 50
      </p>
    </div>
  );
}

function ThemeBlock({ theme }: { theme: 'light' | 'dark' }) {
  // The menu portal renders in body — outside the .dark wrapper, so we pass the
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — dropdown</h3>
        <DropdownSpec portalContainer={portalContainer} />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Dropdown',
  component: Dropdown,
} satisfies Meta<typeof Dropdown>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  args: { children: null },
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
    open: false,
    onOpenChange: fn(),
    children: null,
  },
  argTypes: {
    open: { control: 'boolean' },
    onOpenChange: { control: false },
    children: { control: false },
  },
  render: (args) => (
    <div className="p-20">
      <Dropdown {...args}>
        <DropdownTrigger>
          <Button size="s" variant="secondary">
            Menu
          </Button>
        </DropdownTrigger>
        <DropdownContent>
          <DropdownItem>
            <Pin className="size-3.5 text-fg-muted" />
            Pin
          </DropdownItem>
          <DropdownItem>
            <Link2 className="size-3.5 text-fg-muted" />
            Copy link
          </DropdownItem>
          <DropdownSeparator />
          <DropdownItem danger>
            <Trash2 className="size-3.5" />
            Delete message
          </DropdownItem>
        </DropdownContent>
      </Dropdown>
    </div>
  ),
};
