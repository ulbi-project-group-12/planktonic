import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import {
  Avatar,
  AvatarGroup,
  avatarShapes,
  avatarSizes,
  presenceList,
  type Presence,
} from './avatar';

function Card({ label, children }: { label: string; children: ReactNode }) {
  return (
    // surface background: the 2 px presence ring matches the canvas and does not read as a border
    <div className="rounded-xl border border-line bg-surface p-6">
      <div className="mb-6 text-micro font-medium tracking-wider text-fg-muted uppercase">
        {label}
      </div>
      {children}
    </div>
  );
}

function SizeItem({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col items-center gap-2">
      {children}
      <div className="text-[11px] whitespace-nowrap text-fg-muted">{caption}</div>
    </div>
  );
}

const sizeCaptions: Record<string, string> = {
  s: '24 px — initials 10',
  m: '32 px — lists, messages',
  ml: '36 px — member list',
  l: '40 px — header, presence',
  xl: '48 px — profile',
};

const presenceNames: Record<Presence, string> = {
  online: 'Alex Carter',
  away: 'Maria Stone',
  dnd: 'Daniel Wolfe',
  offline: 'John Peters',
};

const groupUsers = [
  { name: 'Alex Carter' },
  { name: 'Maria Stone' },
  { name: 'Daniel Wolfe' },
  { name: 'John Peters' },
  { name: 'Olivia Smith' },
  { name: 'Peter Falcon' },
];

function AvatarSpec() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="Sizes — radius full, color by name">
        <div className="flex flex-wrap items-end gap-6">
          {avatarSizes.map((size) => (
            <SizeItem key={size} caption={sizeCaptions[size] ?? size}>
              <Avatar name="Alex Carter" size={size} />
            </SizeItem>
          ))}
          <SizeItem caption="no name">
            <Avatar name="" size="l" />
          </SizeItem>
          <SizeItem caption="squircle 36 — members">
            <Avatar name="Alex Cassidy" size="ml" shape="squircle" />
          </SizeItem>
        </div>
      </Card>
      <Card label="Presence — dot 12 · surface ring 2 px">
        <div className="flex flex-wrap items-center gap-6">
          {presenceList.map((presence) => (
            <div key={presence} className="flex items-center gap-2.5">
              <Avatar name={presenceNames[presence]} size="l" presence={presence} />
              <span className="text-caption text-fg-secondary">
                {
                  { online: 'Online', away: 'Away', dnd: 'Do not disturb', offline: 'Offline' }[
                    presence
                  ]
                }
              </span>
            </div>
          ))}
        </div>
      </Card>
      <Card label="Groups — overlap 10 · +N">
        <div className="flex flex-wrap items-center gap-8">
          <AvatarGroup users={groupUsers.slice(0, 3)} size="s" />
          <AvatarGroup users={groupUsers} max={3} size="m" />
          <div className="flex items-center gap-2.5">
            <AvatarGroup users={groupUsers} max={1} size="l" />
            <div className="flex flex-col">
              <span className="text-caption font-bold text-fg-primary">John Peters</span>
              <span className="text-micro text-fg-muted">Online</span>
            </div>
          </div>
        </div>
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — avatars</h3>
        <AvatarSpec />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Avatar',
  component: Avatar,
} satisfies Meta<typeof Avatar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  args: { name: 'Alex Carter' },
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
    name: 'Alex Carter',
    size: 'm',
    src: '',
  },
  argTypes: {
    size: { control: 'select', options: avatarSizes },
    shape: { control: 'select', options: avatarShapes },
    presence: { control: 'select', options: [...presenceList, null] },
  },
};
