import { type ReactElement, useState } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Toast, ToastProvider } from './toast';
import {
  dismissToast,
  DEFAULT_TOAST_DURATION_MS,
  getToasts,
  resetToasts,
  toast,
} from './toast-store';
import { Toaster } from './toaster';
import { Modal } from '@/shared/ui/modal';
import { Select } from '@/shared/ui/select';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

function renderToast(ui: ReactElement) {
  return renderRu(<ToastProvider>{ui}</ToastProvider>);
}

describe('Toast', () => {
  it('renders a toast with a palette icon and title', () => {
    renderToast(<Toast open onOpenChange={vi.fn()} palette="success" title="Задача создана" />);
    const toast = screen.getByText('Задача создана').closest('[data-slot="toast"]');
    expect(toast).not.toBeNull();
    expect(toast).toHaveAttribute('data-palette', 'success');
    expect(toast?.querySelector('svg')).not.toBeNull();
  });

  it('renders a description', () => {
    renderToast(
      <Toast
        open
        onOpenChange={vi.fn()}
        palette="danger"
        title="Генерация не удалась"
        description="Попробуйте ещё раз позже"
      />,
    );
    expect(screen.getByText('Попробуйте ещё раз позже')).toBeInTheDocument();
  });

  it('fires the action', async () => {
    const onClick = vi.fn();
    renderToast(
      <Toast
        open
        onOpenChange={vi.fn()}
        palette="danger"
        title="Не отправлено"
        action={{ label: 'Повторить', onClick }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('closes via the cross', async () => {
    const onOpenChange = vi.fn();
    renderToast(<Toast open onOpenChange={onOpenChange} palette="info" title="PR #128 влит" />);
    await userEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe('Toaster (императивный)', () => {
  it('shows a toast via toast() and hides it via dismissToast()', async () => {
    renderRu(<Toaster />);
    let id = '';
    act(() => {
      id = toast({ title: 'Императивный тост', palette: 'warning' });
    });
    expect(await screen.findByText('Императивный тост')).toBeInTheDocument();
    act(() => {
      dismissToast(id);
    });
    await waitFor(() => {
      expect(screen.queryByText('Императивный тост')).toBeNull();
    });
  });
});

describe('Toaster (автозакрытие)', () => {
  it('auto-dismisses a toast after the default duration', () => {
    vi.useFakeTimers();
    try {
      renderRu(<Toaster />);
      act(() => {
        toast({ title: 'Автотост' });
      });
      expect(screen.getByText('Автотост')).toBeInTheDocument();
      // +300 as a margin: 180 ms hide animation + removal from the store
      act(() => {
        vi.advanceTimersByTime(DEFAULT_TOAST_DURATION_MS + 300);
      });
      expect(screen.queryByText('Автотост')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('respects a custom duration', () => {
    vi.useFakeTimers();
    try {
      renderRu(<Toaster />);
      act(() => {
        toast({ title: 'Быстрый тост', duration: 1000 });
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(screen.getByText('Быстрый тост')).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(800);
      });
      expect(screen.queryByText('Быстрый тост')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps auto-dismiss working for the rest after a manual close', () => {
    vi.useFakeTimers();
    try {
      renderRu(<Toaster />);
      let firstId = '';
      act(() => {
        firstId = toast({ title: 'Первый тост' });
        toast({ title: 'Второй тост' });
      });
      // close the first one explicitly — removal happens after the animation
      act(() => {
        dismissToast(firstId);
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(screen.queryByText('Первый тост')).toBeNull();
      // the second one still goes away on its own timer
      act(() => {
        vi.advanceTimersByTime(DEFAULT_TOAST_DURATION_MS + 300);
      });
      expect(screen.queryByText('Второй тост')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto-dismisses remaining toasts after closing the last one', () => {
    vi.useFakeTimers();
    try {
      renderRu(<Toaster />);
      let secondId = '';
      act(() => {
        toast({ title: 'Тост А' });
        secondId = toast({ title: 'Тост Б' });
      });
      act(() => {
        dismissToast(secondId);
      });
      act(() => {
        vi.advanceTimersByTime(DEFAULT_TOAST_DURATION_MS + 300);
      });
      expect(screen.queryByText('Тост А')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Toaster (Escape)', () => {
  const shown = (title: string) => screen.queryByText(title) !== null;
  const closeButtonOf = (title: string) => {
    const item = screen.getByText(title).closest<HTMLElement>('[data-slot="toast"]');
    return within(item!).getByRole('button', { name: 'Закрыть' });
  };
  /** The page with the toasts, and whether an Escape on its field came through unprevented. */
  function renderPage(...toasts: Parameters<typeof toast>[0][]) {
    const heard: boolean[] = [];
    renderRu(
      <>
        <input
          aria-label="Поле"
          onKeyDown={(event) => {
            heard.push(event.defaultPrevented);
          }}
        />
        <Toaster />
      </>,
    );
    act(() => {
      for (const input of toasts) toast(input);
    });
    return heard;
  }

  it('closes an ordinary toast from anywhere', async () => {
    renderPage({ title: 'Обычный' });
    await userEvent.type(screen.getByLabelText('Поле'), '{Escape}');
    await waitFor(() => {
      expect(shown('Обычный')).toBe(false);
    });
  });

  it('leaves a toast with keepOnEscape and lets the page have the key', async () => {
    const heard = renderPage({ title: 'Важный', keepOnEscape: true });
    await userEvent.type(screen.getByLabelText('Поле'), '{Escape}{Escape}');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(shown('Важный')).toBe(true);
    expect(heard).toEqual([false, false]);
    await userEvent.click(closeButtonOf('Важный'));
    await waitFor(() => {
      expect(shown('Важный')).toBe(false);
    });
  });

  it('closes a toast with keepOnEscape when the focus is in it', async () => {
    renderPage({ title: 'Важный', keepOnEscape: true });
    act(() => {
      closeButtonOf('Важный').focus();
    });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => {
      expect(shown('Важный')).toBe(false);
    });
  });

  it('closes only the toast that has the focus', async () => {
    renderPage({ title: 'Обычный' }, { title: 'Важный', keepOnEscape: true });
    act(() => {
      closeButtonOf('Обычный').focus();
    });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => {
      expect(shown('Обычный')).toBe(false);
    });
    expect(shown('Важный')).toBe(true);
  });
});

describe('Toaster (Escape over dialogs that were open before the toast)', () => {
  const KEPT = 'Важный';
  const shown = () =>
    ['Внешнее', 'Внутреннее', KEPT].filter((title) => screen.queryByText(title) !== null);
  const escape = async () => {
    await userEvent.keyboard('{Escape}');
    // The toast leaves the store after its hide animation.
    await act(() => new Promise((resolve) => setTimeout(resolve, 250)));
  };

  function Dialogs({ isRefusing, onClose }: { isRefusing: boolean; onClose: () => void }) {
    const [open, setOpen] = useState(2);
    const close = (left: number) => () => {
      onClose();
      if (!isRefusing) setOpen(left);
    };
    return (
      <>
        <Toaster />
        <Modal isShown={open > 0} onClose={close(0)} title="Внешнее">
          <Modal isShown={open > 1} onClose={close(1)} title="Внутреннее">
            <input aria-label="Поле" />
            <Select
              aria-label="Выбор"
              options={[{ value: 'a', label: 'Первый' }]}
              value={[]}
              onValueChange={vi.fn()}
            />
          </Modal>
        </Modal>
      </>
    );
  }
  const renderDialogs = (keepOnEscape: boolean, isRefusing = false, prepare?: () => void) => {
    const onClose = vi.fn();
    renderRu(<Dialogs isRefusing={isRefusing} onClose={onClose} />);
    prepare?.();
    act(() => {
      toast({ title: KEPT, keepOnEscape });
    });
    return onClose;
  };

  it('closes the top dialog with each Escape, and a toast with keepOnEscape stays', async () => {
    const onClose = renderDialogs(true);
    act(() => {
      screen.getByLabelText('Поле').focus();
    });
    await escape();
    expect(shown()).toEqual(['Внешнее', KEPT]);
    await escape();
    expect(shown()).toEqual([KEPT]);
    await escape();
    expect(shown()).toEqual([KEPT]);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('asks a dialog that refuses to close, once for each Escape, and closes nothing', async () => {
    const onClose = renderDialogs(true, true);
    await escape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(['Внешнее', 'Внутреннее', KEPT]);
  });

  it('does not close the dialog for an Escape in a list open over it', async () => {
    const onClose = renderDialogs(true, false, () => {
      fireEvent.click(screen.getByLabelText('Выбор'));
    });
    act(() => {
      screen.getByRole('option', { name: 'Первый' }).focus();
    });
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    expect(shown()).toEqual(['Внешнее', 'Внутреннее', KEPT]);
  });

  it('closes an ordinary toast first, then the dialogs', async () => {
    const onClose = renderDialogs(false);
    await escape();
    expect(shown()).toEqual(['Внешнее', 'Внутреннее']);
    expect(onClose).not.toHaveBeenCalled();
    await escape();
    expect(shown()).toEqual(['Внешнее']);
  });
});

describe('Toaster (стек)', () => {
  it('stacks several toasts one under another', async () => {
    renderRu(<Toaster />);
    act(() => {
      toast({ title: 'Первый тост' });
      toast({ title: 'Второй тост' });
      toast({ title: 'Третий тост' });
    });
    const viewport = (await screen.findByText('Первый тост')).closest(
      '[data-slot="toast"]',
    )?.parentElement;
    expect(viewport).not.toBeNull();
    expect(viewport?.children).toHaveLength(3);
    expect(await screen.findByText('Третий тост')).toBeInTheDocument();
  });
});

describe('onRemoved', () => {
  it.each([
    [
      'by its timer',
      () => {
        vi.advanceTimersByTime(1000);
      },
    ],
    ['by hand, before its timer', dismissToast],
    [
      'twice',
      (id: string) => {
        dismissToast(id);
        dismissToast(id);
      },
    ],
  ])('is called once when the toast is closed %s', (_name, close) => {
    vi.useFakeTimers();
    try {
      const onRemoved = vi.fn();
      const id = toast({ title: 'x', duration: 1000, onRemoved });
      toast({ title: 'other', duration: 60_000 });
      expect(onRemoved).not.toHaveBeenCalled();
      close(id);
      vi.advanceTimersByTime(5000);
      expect(onRemoved).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('resetToasts', () => {
  it('leaves no toast and no timer', () => {
    vi.useFakeTimers();
    try {
      toast({ title: 'open' });
      dismissToast(toast({ title: 'closing' }));
      expect(vi.getTimerCount()).toBe(3);
      resetToasts();

      expect(getToasts()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // The set-up of all tests does it after each one: a timer left at the end of a file would run
  // without a `window` and fail the whole run.
  it('is called after each test: a toast is shown', () => {
    toast({ title: 'left behind' });
    expect(getToasts()).toHaveLength(1);
  });
  it('is called after each test: it is gone in the next one', () => {
    expect(getToasts()).toEqual([]);
  });
});
