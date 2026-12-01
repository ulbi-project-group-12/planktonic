import { useState } from 'react';
import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Button } from '@/shared/ui/button';
import { Input } from '@/shared/ui/input';
import { Switch } from '@/shared/ui/switch';
import { Modal, modalSizes, type ModalAction, type ModalSize } from './modal';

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

/** Trigger button + controlled modal in a single example. */
function ModalDemo({
  label,
  title,
  size = 'm',
  primaryAction,
  secondaryAction,
  children,
}: {
  label: string;
  title: string;
  size?: ModalSize;
  primaryAction?: ModalAction;
  secondaryAction?: ModalAction;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const close = () => {
    setOpen(false);
  };
  return (
    <div className="flex min-w-0 flex-col items-start gap-3">
      <Button
        variant="secondary"
        size="s"
        onClick={() => {
          setOpen(true);
        }}
      >
        {label}
      </Button>
      <Modal
        isShown={open}
        onClose={close}
        title={title}
        size={size}
        primaryAction={primaryAction ? { ...primaryAction, onClick: close } : undefined}
        secondaryAction={secondaryAction ? { ...secondaryAction, onClick: close } : undefined}
      >
        {children}
      </Modal>
    </div>
  );
}

function ConfirmExample() {
  return (
    <ModalDemo
      label="Confirmation — destructive"
      title="Delete channel?"
      size="s"
      secondaryAction={{ label: 'Cancel' }}
      primaryAction={{ label: 'Delete', palette: 'danger' }}
    >
      The history will be deleted permanently.
    </ModalDemo>
  );
}

function FormExample() {
  return (
    <ModalDemo
      label="Form — create a task"
      title="New task"
      secondaryAction={{ label: 'Cancel' }}
      primaryAction={{ label: 'Create' }}
    >
      <div className="flex flex-col gap-3">
        <Input label="Task title" placeholder="Task title" />
        <Input label="Assignee" placeholder="Assignee" />
      </div>
    </ModalDemo>
  );
}

function SettingsExample() {
  const [notifications, setNotifications] = useState(true);
  const [isPrivate, setIsPrivate] = useState(false);
  return (
    <ModalDemo label="Settings — no footer" title="# design" size="s">
      <div className="flex flex-col gap-3">
        <Switch
          checked={notifications}
          onCheckedChange={(checked) => {
            setNotifications(checked);
          }}
          label="Notifications"
        />
        <Switch
          checked={isPrivate}
          onCheckedChange={(checked) => {
            setIsPrivate(checked);
          }}
          label="Private"
        />
      </div>
    </ModalDemo>
  );
}

function SizesExample() {
  const [openSize, setOpenSize] = useState<ModalSize | null>(null);
  const close = () => {
    setOpenSize(null);
  };
  return (
    <div className="flex flex-wrap items-start gap-3">
      {modalSizes.map((size) => (
        <Button
          key={size}
          variant="secondary"
          size="s"
          onClick={() => {
            setOpenSize(size);
          }}
        >
          {size.toUpperCase()} — {size === 's' ? 400 : size === 'm' ? 560 : 720}
        </Button>
      ))}
      {modalSizes.map((size) => (
        <Modal
          key={size}
          isShown={openSize === size}
          onClose={close}
          title={`Size ${size.toUpperCase()}`}
          size={size}
          primaryAction={{ label: 'Got it', onClick: close }}
        >
          Window width on desktop — {size === 's' ? 400 : size === 'm' ? 560 : 720} px. The mobile
          sheet is always full screen width.
        </Modal>
      ))}
    </div>
  );
}

function ModalSpec() {
  return (
    <div className="flex flex-col gap-6">
      <Card label="Dialogs — overlay + card">
        <div className="flex flex-wrap items-start gap-6">
          <ConfirmExample />
          <FormExample />
          <SettingsExample />
        </div>
      </Card>
      <Card label="Sizes — S 400 · M 560 · L 720 (desktop)">
        <SizesExample />
      </Card>
      <p className="text-[11px] text-fg-muted">
        bg/overlay #0F121C 48% · radius 16 · z/modal 50 · Esc and overlay click close · focus trap
        inside · up to 1023 px a bottom sheet with swipe-down, from 1024 px a centered window with a
        close button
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — modals</h3>
        <ModalSpec />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Modal',
  component: Modal,
} satisfies Meta<typeof Modal>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  // Demo modals manage their own state; args is only here because of the
  // required isShown in the story type.
  args: { isShown: false },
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
    isShown: true,
    title: 'New task',
    size: 'm',
    children: 'Modal body: a description, a form or settings.',
    secondaryAction: { label: 'Cancel' },
    primaryAction: { label: 'Create' },
  },
  argTypes: {
    size: { control: 'select', options: modalSizes },
  },
};
