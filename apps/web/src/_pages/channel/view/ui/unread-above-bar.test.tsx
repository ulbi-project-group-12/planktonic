import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { UnreadAboveBar } from './unread-above-bar';

function props(overrides: Partial<Parameters<typeof UnreadAboveBar>[0]> = {}) {
  return {
    count: 3,
    markPending: false,
    markError: null,
    onGo: vi.fn(),
    onMarkAllRead: vi.fn(),
    ...overrides,
  };
}

describe('UnreadAboveBar (UL-788)', () => {
  it('shows the count and both actions as keyboard-reachable buttons', async () => {
    const user = userEvent.setup();
    const input = props();
    renderWithIntl(<UnreadAboveBar {...input} />);

    expect(screen.getByText('3 unread messages above')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Go to first unread' }));
    expect(input.onGo).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    expect(input.onMarkAllRead).toHaveBeenCalledOnce();
  });

  it('is hidden at zero, while its polite status region stays mounted', () => {
    renderWithIntl(<UnreadAboveBar {...props({ count: 0 })} />);
    expect(screen.queryByText(/unread messages above/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Unread messages above status')).toBeInTheDocument();
  });

  it('keeps the bar after a failed mark, explains it, and offers retry', async () => {
    const user = userEvent.setup();
    const input = props({ markError: new Error('network down') });
    renderWithIntl(<UnreadAboveBar {...input} />);

    expect(
      screen.getByText("Couldn't mark the channel read. Try again.", { selector: 'p[id]' }),
    ).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry).toHaveAccessibleDescription("Couldn't mark the channel read. Try again.");
    await user.click(retry);
    expect(input.onMarkAllRead).toHaveBeenCalledOnce();
  });

  it('announces itself also when the count changes right after it appeared', async () => {
    const { rerender } = renderWithIntl(<UnreadAboveBar {...props({ count: 19 })} />);
    rerender(<UnreadAboveBar {...props({ count: 18 })} />);
    expect(
      await screen.findByText(/There are unread messages above the current position/),
    ).toBeInTheDocument();
  });

  it('announces success once a mark succeeds, when the bar is gone', async () => {
    renderWithIntl(<UnreadAboveBar {...props({ marked: 'all', count: 0 })} />);
    expect(await screen.findByText('Channel marked as read.')).toBeInTheDocument();
  });

  it('does not say that the whole channel was marked while something is left', async () => {
    renderWithIntl(<UnreadAboveBar {...props({ marked: 'part' })} />);
    expect(
      await screen.findByText('Marked as read. Newer messages are still unread.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Channel marked as read.')).not.toBeInTheDocument();
  });

  it('says only that the mark was made when the server did not say what is left', async () => {
    renderWithIntl(<UnreadAboveBar {...props({ marked: 'unknown' })} />);
    expect(await screen.findByText('Marked as read.')).toBeInTheDocument();
  });

  // UL-855: a call that ends leaves the right edge of the narrow bar where the call summary
  // button was, so the mark is drawn left of the jump. jsdom has no layout: the class holds it.
  it('keeps Mark all read off the right edge of a narrow screen', () => {
    renderWithIntl(<UnreadAboveBar {...props()} />);
    const mark = screen.getByRole('button', { name: 'Mark all read' });
    expect(mark.parentElement).toHaveClass('max-desktop-s:flex-row-reverse');
    expect(mark.previousElementSibling).toHaveTextContent('Go to first unread');
  });

  it('uses the Russian few and many plural forms', () => {
    const { rerender } = renderWithIntl(<UnreadAboveBar {...props({ count: 2 })} />, {
      locale: 'ru',
    });
    expect(screen.getByText('Выше 2 непрочитанных сообщения')).toBeInTheDocument();

    rerender(<UnreadAboveBar {...props({ count: 5 })} />);
    expect(screen.getByText('Выше 5 непрочитанных сообщений')).toBeInTheDocument();
  });
});
