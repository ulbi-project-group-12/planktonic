import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { PullRequestCard } from './pull-request-card';

const pullRequest = {
  number: 12,
  title: 'Add the launch checklist to the onboarding page',
  url: 'https://github.com/acme/web/pull/12',
  authorLogin: 'octocat',
  state: 'OPEN' as const,
  ciState: null,
  reviewState: null,
  reviewRequested: 0,
};

const meta = {
  title: 'entities/PullRequestCard',
  component: PullRequestCard,
  args: { pullRequest },
  parameters: { layout: 'padded' },
} satisfies Meta<typeof PullRequestCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {};

export const Draft: Story = { args: { pullRequest: { ...pullRequest, state: 'DRAFT' } } };

export const Merged: Story = {
  args: {
    pullRequest: { ...pullRequest, state: 'MERGED', ciState: 'SUCCESS', reviewState: 'APPROVED' },
  },
};

export const Closed: Story = { args: { pullRequest: { ...pullRequest, state: 'CLOSED' } } };

export const ChecksFailed: Story = {
  args: { pullRequest: { ...pullRequest, ciState: 'FAILURE' } },
};

export const ChecksWithoutResult: Story = {
  args: { pullRequest: { ...pullRequest, ciState: 'NEUTRAL' } },
};

export const ChangesRequested: Story = {
  args: { pullRequest: { ...pullRequest, reviewState: 'CHANGES_REQUESTED' } },
};

export const ReviewRequested: Story = {
  args: { pullRequest: { ...pullRequest, reviewRequested: 2 } },
};

export const LongTitle: Story = {
  args: {
    pullRequest: {
      ...pullRequest,
      title: `${'A very long pull request title that never ends '.repeat(6)}${'x'.repeat(40)}`,
      authorLogin: 'a-rather-long-login-of-a-person-somewhere',
    },
  },
};

export const PhoneWidth: Story = {
  args: {
    pullRequest: {
      ...pullRequest,
      ciState: 'FAILURE',
      reviewState: 'CHANGES_REQUESTED',
    },
  },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 320 }}>
        <Story />
      </div>
    ),
  ],
};

export const Dark: Story = {
  ...Merged,
  globals: { theme: 'dark' },
};
