import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import type { RequestHandler } from 'msw';
import { useRef } from 'react';
import { expect, screen, userEvent, waitFor, within } from 'storybook/test';
import { ApiError } from '@/shared/api';
import {
  AI_REQUEST_MOCK_ID,
  aiRequestHandlers,
  aiTaskDraftsHandlers,
  aiTaskDraftsMock,
  getTaskCreateMockHandler201,
  getTaskListAssigneesMockHandler200,
  startApiMocks,
} from '@/shared/api-mocks';
import {
  beginRequest,
  acceptRequest,
  openForm,
  resetThreadDrafts,
  setTaskResult,
  threadDraftsKey,
} from '../model/task-drafts-store';
import { SuggestTasks } from './suggest-tasks';

const SLUG = 'alpha-team';
const CHANNEL = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const ROOT = '019a8f00-0000-7000-8000-000000000301';
const KEY = threadDraftsKey(SLUG, ROOT);
const ANN = { id: '019a8f00-0000-7000-8000-000000000c01', name: 'Анна Смирнова' };

function Thread(props: { rootId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} tabIndex={-1}>
      <SuggestTasks
        workspaceSlug={SLUG}
        channelId={CHANNEL}
        projectKey="WEB"
        isOffered
        isRefused={false}
        shownTo={null}
        onClosed={() => ref.current?.focus()}
        {...props}
      />
    </div>
  );
}

const meta = {
  title: 'features/SuggestTasks',
  component: Thread,
  args: { rootId: ROOT },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button'));
  },
} satisfies Meta<typeof Thread>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The mocks of one state and the drafts the window opens on, an empty store without `prepare`. */
function state(handlers: RequestHandler[], prepare?: () => void): Pick<Story, 'loaders'> {
  return {
    loaders: [
      async () => {
        await startApiMocks({
          workerUrl: new URL('mockServiceWorker.js', window.location.href).href,
          handlers: [getTaskListAssigneesMockHandler200([ANN]), ...handlers],
        });
        resetThreadDrafts();
        prepare?.();
        return {};
      },
    ],
  };
}

const openDrafts = () => {
  beginRequest(KEY, { workspaceSlug: SLUG, projectKey: 'WEB', channelId: CHANNEL });
  acceptRequest(KEY, AI_REQUEST_MOCK_ID);
  openForm(KEY, AI_REQUEST_MOCK_ID, aiTaskDraftsMock(ANN.id));
};

export const Waiting: Story = state(aiRequestHandlers('queued'));
export const Empty: Story = state(aiTaskDraftsHandlers([]));
export const Hidden: Story = state(aiTaskDraftsHandlers(null));
export const LimitReached: Story = state(aiRequestHandlers('quota-exhausted'));
export const Form: Story = state([getTaskCreateMockHandler201()], openDrafts);
export const PartialFailure: Story = state([getTaskCreateMockHandler201()], () => {
  openDrafts();
  setTaskResult(KEY, 0, { status: 'created', taskKey: 'WEB-12', assignee: 'refused' });
  setTaskResult(KEY, 1, { status: 'failed', error: { code: 'task.write_forbidden' } });
  setTaskResult(KEY, 2, { status: 'unknown' });
});
/** The person may not create tasks any more: the row without an answer can only be removed. */
export const RepeatRefused: Story = {
  ...state([], openDrafts),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button'));
    const row = within(await screen.findByRole('group', { name: /^(Task|Задача) 2$/ }));
    // After the opening, which forgets a refusal: it may have passed.
    setTaskResult(KEY, 1, {
      status: 'unknown',
      repeat: { error: new ApiError(403, { code: 'task.write_forbidden' }), isUnanswered: false },
    });
    await waitFor(() =>
      expect(
        row.getByRole('button', { name: /^(Checked, remove|Проверено, убрать)$/ }),
      ).toBeEnabled(),
    );
    await expect(
      row.queryByRole('button', { name: /^(Send again|Отправить ещё раз)$/ }),
    ).not.toBeInTheDocument();
  },
};
