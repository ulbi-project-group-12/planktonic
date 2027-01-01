import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { fn } from 'storybook/test';
import { Conceal } from '../conceal';
import { UnconfirmedNotice } from './unconfirmed-notice';

const meta = {
  title: 'shared/ui/UnconfirmedNotice',
  component: UnconfirmedNotice,
  args: {
    unconfirmed: { isFailed: true, isReading: false, retry: fn() },
    loading: 'Loading messages',
    failed: 'Couldn’t load the messages',
    className: 'absolute inset-x-0 top-0 max-h-full',
    onFocusLost: fn(),
  },
  decorators: [
    (Story) => (
      <div className="bg-app p-6 text-body text-fg-primary">
        <Conceal isConcealed className="relative h-40 max-w-sm rounded-xl border border-line">
          <p>What nobody has confirmed keeps its place here.</p>
          <Story />
        </Conceal>
      </div>
    ),
  ],
} satisfies Meta<typeof UnconfirmedNotice>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Failed: Story = {};

export const Loading: Story = {
  args: { unconfirmed: { isFailed: false, isReading: true, retry: fn() } },
};

export const WithWhatWaits: Story = {
  args: { waits: 'You can save once the page has loaded again' },
};
