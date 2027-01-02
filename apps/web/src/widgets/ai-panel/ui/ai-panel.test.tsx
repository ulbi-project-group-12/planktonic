import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_REQUEST_MOCK_ID, aiOfferedHandler, aiRequestHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { AiPanel } from './ai-panel';

describe('AiPanel', () => {
  beforeEach(() => {
    server.use(aiOfferedHandler());
  });

  it('opens a labelled panel on the question field and gives the focus back', async () => {
    const user = userEvent.setup();
    renderWithApi(<AiPanel workspaceSlug="team" />);
    const button = await screen.findByRole('button', { name: 'AI assistant' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(button);
    expect(screen.getByRole('dialog')).toHaveAccessibleName('AI assistant');
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Question' })).toHaveFocus();
    });

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the typed question through Escape and reopening', async () => {
    const user = userEvent.setup();
    renderWithApi(<AiPanel workspaceSlug="drafts" />);
    await user.click(await screen.findByRole('button', { name: 'AI assistant' }));
    await user.type(screen.getByRole('textbox'), 'Half a question');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'AI assistant' }));
    expect(screen.getByRole('textbox')).toHaveValue('Half a question');
  });

  it('closes when a source is opened, and takes the focus back without scrolling', async () => {
    server.use(...aiRequestHandlers('done'));
    window.sessionStorage.setItem('ai-panel:sources', AI_REQUEST_MOCK_ID);
    const push = vi.fn();
    const router = { push, pathname: '/', asPath: '/', query: {} };
    renderWithApi(
      // The link navigates only where there is a router.
      <RouterContext value={router as unknown as ComponentProps<typeof RouterContext>['value']}>
        <AiPanel workspaceSlug="sources" />
      </RouterContext>,
    );
    const button = await screen.findByRole('button', { name: 'AI assistant' });
    await userEvent.click(button);
    const [mark] = await screen.findAllByRole('link');
    const focus = vi.spyOn(button, 'focus');

    fireEvent.click(mark!);
    expect(push).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    // The channel is scrolling to the source at that moment.
    expect(focus).toHaveBeenCalled();
    for (const [options] of focus.mock.calls)
      expect(options).toMatchObject({ preventScroll: true });
    window.sessionStorage.clear();
  });

  it.each([
    ['is switched off', () => aiOfferedHandler(false)],
    // An api from before the field, during a deploy.
    [
      'is not said',
      () => http.get('*/api/workspaces/:slug', () => HttpResponse.json({ name: 'Team' })),
    ],
  ])('keeps only the place of its button while AI %s', async (_name, handler) => {
    const asked = vi.fn();
    server.use(handler());
    server.events.on('response:mocked', asked);
    const { queryClient } = renderWithApi(<AiPanel workspaceSlug="team" />);
    const slot = () => document.querySelector('[data-slot="ai-panel-slot"]');
    // While the workspace loads.
    expect(slot()).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(asked).toHaveBeenCalled();
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(slot()).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    server.events.removeAllListeners();
  });

  it('stays open, with what was typed, when AI is switched off meanwhile', async () => {
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<AiPanel workspaceSlug="switched" />);
    await user.click(await screen.findByRole('button', { name: 'AI assistant' }));
    await user.type(screen.getByRole('textbox'), 'Half a question');

    server.use(aiOfferedHandler(false));
    await act(() => queryClient.refetchQueries());

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Half a question');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: 'AI assistant' })).not.toBeInTheDocument();
  });

  it('sends the focus to the next control when its button is gone at closing', async () => {
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(
      <>
        <AiPanel workspaceSlug="gone" />
        <button type="button">Theme</button>
      </>,
    );
    await user.click(await screen.findByRole('button', { name: 'AI assistant' }));

    server.use(aiOfferedHandler(false));
    await act(() => queryClient.refetchQueries());
    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Theme' })).toHaveFocus();
    });
  });

  // The shell keys the panel by workspace; here it does not, which is the stricter case.
  it.each([
    ['is still asked', () => new Promise<never>(() => undefined)],
    ['says no', () => HttpResponse.json({ aiEnabled: false })],
  ])('has no button in a workspace whose answer %s after one that said yes', async (_n, other) => {
    server.use(http.get('*/api/workspaces/second', other), aiOfferedHandler());
    const { rerender, queryClient } = renderWithApi(<AiPanel workspaceSlug="first" />);
    await screen.findByRole('button', { name: 'AI assistant' });

    rerender(<AiPanel workspaceSlug="second" />);
    expect(screen.queryByRole('button', { name: 'AI assistant' })).not.toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(queryClient.getQueryData(['/api/workspaces/first'])).toBeDefined();
    expect(screen.queryByRole('button', { name: 'AI assistant' })).not.toBeInTheDocument();
  });

  it('speaks Russian', async () => {
    renderWithApi(<AiPanel workspaceSlug="team" />, { locale: 'ru' });
    await userEvent.click(await screen.findByRole('button'));
    expect(screen.getByRole('dialog').textContent).toContain('Вопрос');
  });
});
