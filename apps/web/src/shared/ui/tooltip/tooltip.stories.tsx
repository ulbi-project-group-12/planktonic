import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { useCallback, useState } from 'react';
import { Button } from '@/shared/ui/button';
import { Tooltip, tooltipSides, TooltipProvider, type TooltipSide } from './tooltip';

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="ml-1 rounded border border-line bg-sunken px-1 py-px font-mono text-[10px]">
      {children}
    </kbd>
  );
}

function Section({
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
      <div className="mb-6 text-micro font-medium tracking-wider text-fg-muted uppercase">
        {label}
      </div>
      <div className="grid grid-cols-[140px_1fr] items-center gap-4">
        <div className="min-w-0">
          <div className="text-caption font-bold text-fg-primary">{label}</div>
          <div className="text-[11px] text-fg-muted">{caption}</div>
        </div>
        <div className="flex flex-wrap items-center gap-10 py-6">{children}</div>
      </div>
    </div>
  );
}

function SideDemo({
  side,
  label,
  portalContainer,
}: {
  side: TooltipSide;
  label: string;
  portalContainer?: HTMLElement | null;
}) {
  return (
    <Tooltip content={label} side={side} portalContainer={portalContainer}>
      <Button variant="subtle" size="s">
        Hover me
      </Button>
    </Tooltip>
  );
}

function TooltipSpec({ portalContainer }: { portalContainer?: HTMLElement | null }) {
  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-xl border border-line bg-app p-6">
        <div className="mb-6 text-micro font-medium tracking-wider text-fg-muted uppercase">
          Positions — the arrow points to the trigger
        </div>
        <div className="flex flex-wrap items-center gap-10 py-6">
          <SideDemo side="top" label="Create task" portalContainer={portalContainer} />
          <SideDemo side="right" label="To top" portalContainer={portalContainer} />
          <SideDemo side="bottom" label="Reactions" portalContainer={portalContainer} />
          <SideDemo side="left" label="Pin" portalContainer={portalContainer} />
        </div>
      </div>
      <Section label="Variants" caption="delay · title · kbd · description">
        <Tooltip
          content="Create a task from the message"
          side="bottom"
          portalContainer={portalContainer}
        >
          <Button variant="subtle" size="s">
            From a message
          </Button>
        </Tooltip>
        <Tooltip
          side="bottom"
          portalContainer={portalContainer}
          content={
            <span>
              Save to favorites
              <span className="mt-0.5 block text-fg-secondary">
                The message will be added to your personal list
              </span>
            </span>
          }
        >
          <Button variant="subtle" size="s">
            With description
          </Button>
        </Tooltip>
        <Tooltip
          side="bottom"
          portalContainer={portalContainer}
          content={<span>Search{<Kbd>Ctrl K</Kbd>}</span>}
        >
          <Button variant="subtle" size="s">
            With kbd
          </Button>
        </Tooltip>
        <Tooltip
          side="bottom"
          portalContainer={portalContainer}
          content="Members of a private channel are visible only to its members — long text wraps to the width"
        >
          <Button variant="subtle" size="s">
            max-width 280 · wrap
          </Button>
        </Tooltip>
      </Section>
      <p className="text-[11px] text-fg-muted">
        appears instantly · radius 8 · pad 8/12 · surface background
      </p>
    </div>
  );
}

function ThemeBlock({ theme }: { theme: 'light' | 'dark' }) {
  // The tooltip portal renders in body — outside the .dark wrapper, so we pass the
  // themed container explicitly so the cloud inherits the block theme tokens.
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
        <h3 className="mb-4 text-body-l font-bold text-fg-primary">Atoms — tooltips</h3>
        <TooltipSpec portalContainer={portalContainer} />
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/Tooltip',
  component: Tooltip,
} satisfies Meta<typeof Tooltip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const States: Story = {
  // renders the light and dark blocks itself, so the toolbar theme is locked to light
  globals: { theme: 'light' },
  args: { content: 'Create task', children: <button type="button">Hover me</button> },
  parameters: { layout: 'fullscreen' },
  render: () => (
    <TooltipProvider>
      <div className="flex flex-col gap-10 bg-app p-8 font-sans">
        <ThemeBlock theme="light" />
        <ThemeBlock theme="dark" />
      </div>
    </TooltipProvider>
  ),
};

export const Playground: Story = {
  args: {
    content: 'Create task',
    side: 'top',
    delayDuration: 300,
    maxWidth: 280,
    children: <button type="button">Hover me</button>,
  },
  argTypes: {
    content: { control: 'text' },
    side: { control: 'select', options: tooltipSides },
    delayDuration: { control: 'number' },
    maxWidth: { control: 'number' },
    open: { control: false },
    onOpenChange: { control: false },
    children: { control: false },
  },
  decorators: [
    (StoryComponent) => (
      <TooltipProvider>
        <div className="p-20">
          <StoryComponent />
        </div>
      </TooltipProvider>
    ),
  ],
  render: (args) => (
    <Tooltip {...args}>
      <Button variant="subtle" size="s">
        Hover me
      </Button>
    </Tooltip>
  ),
};
