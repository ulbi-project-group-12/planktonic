import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('uses the Russian few and many plural forms', () => {
    const { rerender } = renderWithIntl(<UnreadAboveBar {...props({ count: 2 })} />, {
      locale: 'ru',
    });
    expect(screen.getByText('Выше 2 непрочитанных сообщения')).toBeInTheDocument();

    rerender(<UnreadAboveBar {...props({ count: 5 })} />);
    expect(screen.getByText('Выше 5 непрочитанных сообщений')).toBeInTheDocument();
  });
});

// UL-855: jsdom has no layout, so the bar's place and the reports of its area are played by hand.
describe('UnreadAboveBar: a press right after the bar appeared or moved', () => {
  let now = 0;
  let top = 0;
  let resize: () => void = () => {};
  const observed: Element[] = [];

  function setUp(input: ReturnType<typeof props>) {
    now = 1000;
    top = 120;
    observed.length = 0;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, top, 300, 48),
    );
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = () => {
            callback([], this as never);
          };
        }
        observe(element: Element) {
          observed.push(element);
        }
        disconnect() {}
      },
    );
    const view = renderWithIntl(
      <div data-testid="area">
        <div>
          <UnreadAboveBar {...input} />
        </div>
      </div>,
    );
    resize();
    return view;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const markAll = () => screen.getByRole('button', { name: 'Mark all read' });

  it('ignores it just after the bar appeared and takes it later', async () => {
    const user = userEvent.setup();
    const input = props();
    setUp(input);

    now += 499;
    await user.click(markAll());
    expect(input.onMarkAllRead).not.toHaveBeenCalled();

    now += 1;
    await user.click(markAll());
    expect(input.onMarkAllRead).toHaveBeenCalledOnce();
  });

  it('ignores it just after the bar moved', async () => {
    const user = userEvent.setup();
    const input = props();
    setUp(input);
    expect(observed).toEqual([screen.getByTestId('area')]);

    now += 10_000;
    top = 68;
    resize();
    now += 300;
    await user.click(markAll());
    expect(input.onMarkAllRead).not.toHaveBeenCalled();

    now += 200;
    await user.click(markAll());
    expect(input.onMarkAllRead).toHaveBeenCalledOnce();
  });

  it('takes it just after the window changed its height and the bar stayed', async () => {
    const user = userEvent.setup();
    const input = props();
    setUp(input);

    now += 10_000;
    resize();
    await user.click(markAll());
    expect(input.onMarkAllRead).toHaveBeenCalledOnce();
  });

  it('takes a keyboard press at once', async () => {
    const user = userEvent.setup();
    const input = props();
    setUp(input);

    markAll().focus();
    await user.keyboard('{Enter}');
    expect(input.onMarkAllRead).toHaveBeenCalledOnce();
  });
});
