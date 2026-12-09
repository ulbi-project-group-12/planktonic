import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { BrandMark } from './brand-mark';

function ThemeBlock({ theme }: { theme: 'light' | 'dark' }) {
  return (
    <div className={theme === 'dark' ? 'dark' : undefined}>
      <div className="rounded-2xl border border-line bg-surface p-6">
        <h2 className="mb-6 text-base font-bold text-fg-primary">
          {theme === 'light' ? 'Light theme' : 'Dark theme'}
        </h2>
        <div className="flex flex-wrap items-end gap-8">
          {['size-6', 'size-8', 'size-10', 'size-16'].map((size) => (
            <div key={size} className="flex flex-col items-center gap-2">
              <BrandMark className={size} />
              <span className="text-[11px] text-fg-muted">{size}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const meta = {
  title: 'shared/Atoms/BrandMark',
  component: BrandMark,
} satisfies Meta<typeof BrandMark>;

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
  args: { className: 'size-8' },
};
