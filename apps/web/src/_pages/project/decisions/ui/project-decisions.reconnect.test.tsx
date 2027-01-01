import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { useChannelAccessEvents } from '@/entities/channel';
import { useTaskRealtimeEvents } from '@/entities/task';
import { openReconnectingList, reconnectTests, resetReconnectsAround } from '@/shared/lib/testing';
import { ProjectDecisions } from './project-decisions';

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
const AT = '2026-12-10T09:00:00.000Z';
const WORKSPACE = `/api/workspaces/${SLUG}`;
const PROJECT = `${WORKSPACE}/projects/${KEY}`;
const project = { workspaceSlug: SLUG, projectKey: KEY };

const useEvents = () => {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
};

resetReconnectsAround();

const list = {
  name: 'decisions',
  url: `${PROJECT}/decisions`,
  body: [
    {
      id: id('f1'),
      projectKey: KEY,
      title: SECRET,
      body: 'Because.',
      status: 'ACCEPTED',
      author: ann,
      createdAt: AT,
      sourceMessage: null,
      sourceThread: null,
      supersedes: null,
      supersedeReason: null,
      supersededBy: null,
    },
  ],
  ui: <ProjectDecisions {...project} />,
  useEvents,
  shown: SECRET,
};

reconnectTests(list);

describe('what a person was doing next to the list that left (UL-1115)', () => {
  it('brings a typed task key back with its decision, and the focus', async () => {
    const user = userEvent.setup();
    const shown = await openReconnectingList(list);
    const field = () => screen.getByRole('combobox', { name: /Link a task to/ });
    await user.type(field(), 'WEB-1');

    await shown.reconnect();
    await shown.answer('broken');
    await waitFor(() => {
      expect(shown.isShown()).toBe(false);
    });
    await shown.reconnect();
    await shown.answer('good');
    await waitFor(() => {
      expect(field()).toHaveValue('WEB-1');
    });
    expect(field()).toHaveFocus();
  });

  it('gives the focus back also when the log left while another tab was in front', async () => {
    const user = userEvent.setup();
    const shown = await openReconnectingList(list);
    const field = () => screen.getByRole('combobox', { name: /Link a task to/ });
    await user.type(field(), 'WEB-1');
    // As a browser does it: the field loses the focus and stays the active element.
    fireEvent.blur(field());
    await shown.reconnect();
    await shown.answer('broken');
    await shown.reconnect();
    await shown.answer('good');
    await waitFor(() => {
      expect(field()).toHaveFocus();
    });
  });

  it('leaves the focus alone when the person has gone elsewhere before the log came back', async () => {
    const user = userEvent.setup();
    const shown = await openReconnectingList({
      ...list,
      ui: (
        <>
          {list.ui}
          <input aria-label="Elsewhere" />
        </>
      ),
    });
    await user.type(screen.getByRole('combobox', { name: /Link a task to/ }), 'WEB-1');
    await shown.reconnect();
    await shown.answer('broken');
    await user.click(screen.getByRole('textbox', { name: 'Elsewhere' }));
    await shown.reconnect();
    await shown.answer('good');
    await waitFor(() => {
      expect(shown.isShown()).toBe(true);
    });
    expect(screen.getByRole('textbox', { name: 'Elsewhere' })).toHaveFocus();
  });

  it('does not take the focus later, when the person has gone elsewhere and left that too', async () => {
    const user = userEvent.setup();
    const shown = await openReconnectingList({
      ...list,
      ui: (
        <>
          {list.ui}
          <input aria-label="Elsewhere" />
        </>
      ),
    });
    await user.type(screen.getByRole('combobox', { name: /Link a task to/ }), 'WEB-1');
    await shown.reconnect();
    await shown.answer('broken');
    const elsewhere = screen.getByRole('textbox', { name: 'Elsewhere' });
    await user.click(elsewhere);
    elsewhere.blur();
    await shown.reconnect();
    await shown.answer('good');
    await waitFor(() => {
      expect(shown.isShown()).toBe(true);
    });
    expect(document.body).toHaveFocus();
  });

  it('does not take the focus to a field that is scrolled out of view', async () => {
    const user = userEvent.setup();
    const shown = await openReconnectingList(list);
    await user.type(screen.getByRole('combobox', { name: /Link a task to/ }), 'WEB-1');
    await shown.reconnect();
    await shown.answer('broken');
    const rect = vi
      .spyOn(HTMLInputElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ top: window.innerHeight + 1, bottom: window.innerHeight + 41 } as DOMRect);
    onTestFinished(() => {
      rect.mockRestore();
    });
    await shown.reconnect();
    await shown.answer('good');
    const field = await screen.findByRole('combobox', { name: /Link a task to/ });
    expect(field).toHaveValue('WEB-1');
    expect(field).not.toHaveFocus();
  });
});
