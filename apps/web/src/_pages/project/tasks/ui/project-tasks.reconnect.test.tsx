import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useChannelAccessEvents } from '@/entities/channel';
import { useTaskRealtimeEvents } from '@/entities/task';
import { openReconnectingList, reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { ProjectTasks } from './project-tasks';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const SLUG = 'team';
const KEY = 'WEB';
const SECRET = 'Secret plan';
const id = (end: string) => `0198e99f-5b4d-7b3f-b58f-0e675c876e${end}`;
const ann = { id: id('a1'), name: 'Ann' };
const WORKSPACE = `/api/workspaces/${SLUG}`;
const PROJECT = `${WORKSPACE}/projects/${KEY}`;
const project = { workspaceSlug: SLUG, projectKey: KEY };
const column = { id: id('d1'), name: 'To do', category: 'TODO' };

const task = {
  id: id('e1'),
  key: 'WEB-1',
  number: 1,
  title: SECRET,
  status: 'TODO',
  column,
  author: ann,
  assignee: null,
  version: 1,
  priority: 'MEDIUM',
  dueAt: null,
};

const useEvents = () => {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
};

// jsdom does not implement it; the create window calls it.
Element.prototype.scrollIntoView = () => undefined;

resetReconnectsAround();

const list = {
  name: 'the task list',
  url: `${PROJECT}/tasks`,
  body: [task],
  ui: <ProjectTasks {...project} />,
  useEvents,
  shown: SECRET,
};

reconnectTests(list);

describe('what a person was doing next to the list that left (UL-1115)', () => {
  it('keeps the window of a new task open, with its text and the focus', async () => {
    const user = userEvent.setup();
    const shown = await openReconnectingList(list);
    await user.click(screen.getByRole('button', { name: 'New task' }));
    const title = screen.getByRole('textbox', { name: 'Title' });
    await user.type(title, 'Half a thou');

    await shown.reconnect();
    await shown.answer('broken');
    await waitFor(() => {
      expect(shown.isShown()).toBe(false);
    });
    expect(title).toHaveFocus();
    await user.type(title, 'ght');
    expect(title).toHaveValue('Half a thought');

    await shown.reconnect();
    await shown.answer('good');
    expect(title).toHaveValue('Half a thought');
    expect(title).toHaveFocus();
  });
});
