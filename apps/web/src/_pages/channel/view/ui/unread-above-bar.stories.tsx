import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn } from 'storybook/test';
import { UnreadAboveBar } from './unread-above-bar';

const meta = {
  title: 'pages/Channel/UnreadAboveBar',
  component: UnreadAboveBar,
  args: {
    count: 12,
    markPending: false,
    markError: null,
    markSucceeded: false,
    onGo: fn(),
    onMarkAllRead: fn(),
    onFocusFeed: fn(),
  },
  parameters: { layout: 'padded' },
} satisfies Meta<typeof UnreadAboveBar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const MarkFailed: Story = {
  args: { markError: new Error('offline') },
};

export const Marking: Story = {
  args: { markPending: true },
};

export const Narrow: Story = {
  args: { count: 128 },
  decorators: [
    (Story) => (
      <div className="w-80">
        <Story />
      </div>
    ),
  ],
};
