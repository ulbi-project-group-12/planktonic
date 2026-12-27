import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { type TaskPullRequest, taskKeys } from '@/entities/task';
import { TaskPullRequests } from './task-pull-requests';

const project = { workspaceSlug: 'acme', projectKey: 'WEB' };

const pullRequest = (number: number, change: Partial<TaskPullRequest> = {}): TaskPullRequest => ({
  id: `id-${String(number)}`,
  number,
  title: 'WEB-12 Sign in with a passkey',
  url: `https://github.com/acme/web/pull/${String(number)}`,
  authorLogin: 'octocat',
  state: 'OPEN',
  ciState: 'SUCCESS',
  reviewState: 'APPROVED',
  reviewRequested: 0,
  source: 'TITLE',
  drives: true,
  manual: false,
  ...change,
});

/** The block with an answer already loaded; it asks for nothing. */
function Loaded({
  pullRequests,
  canLink = true,
}: {
  pullRequests: TaskPullRequest[];
  canLink?: boolean;
}) {
  const queryClient = useQueryClient();
  const [ready] = useState(() => {
    const key = taskKeys.pullRequests('acme', 'WEB', 'WEB-12');
    queryClient.setQueryDefaults(key, { staleTime: Infinity });
    queryClient.setQueryData(key, { pullRequests, canLink });
    return true;
  });
  return (
    <div className="w-[min(44rem,90vw)]">
      {ready ? <TaskPullRequests {...project} taskKey="WEB-12" /> : null}
    </div>
  );
}

const meta = {
  title: 'Pages/Task/TaskPullRequests',
  component: Loaded,
  // Mounted anew, and so loaded anew, after a change in the Controls.
  render: (args) => <Loaded key={JSON.stringify(args)} {...args} />,
} satisfies Meta<typeof Loaded>;

export default meta;

type Story = StoryObj<typeof meta>;

export const EveryState: Story = {
  args: {
    pullRequests: [
      pullRequest(3, { state: 'DRAFT', ciState: null, reviewState: null }),
      pullRequest(7, { ciState: 'FAILURE', reviewState: 'CHANGES_REQUESTED' }),
      pullRequest(9, { state: 'MERGED' }),
      pullRequest(12, { state: 'CLOSED', ciState: 'NEUTRAL', reviewState: null }),
    ],
  },
};

export const OnlyMentions: Story = {
  args: { pullRequests: [pullRequest(7, { source: 'BODY', drives: false })] },
};

export const Empty: Story = { args: { pullRequests: [] } };

/** For a reader who may not link one: the same height without the button. */
export const EmptyWithoutTheRight: Story = { args: { pullRequests: [], canLink: false } };

const byHand = { manual: true, source: 'MANUAL', drives: false } as const;

export const LinkedByHand: Story = {
  args: {
    pullRequests: [
      pullRequest(7, { title: 'Sign in with a passkey', ...byHand }),
      pullRequest(9, { manual: true }),
    ],
  },
};

/** An address that is refused before it is sent. */
export const LinkDialog: Story = {
  args: { pullRequests: [] },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: /pull request|пул-реквест/i }));
    await userEvent.keyboard('{Enter}');
  },
};

export const UnlinkDialog: Story = {
  args: { pullRequests: [pullRequest(7, { title: 'Sign in with a passkey', ...byHand })] },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: /#7/ }));
  },
};
