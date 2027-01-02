import { act, createEvent, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRateLimitWait } from '@/shared/lib';
import { renderWithIntl } from '@/shared/lib/testing';
import type { ComposerUpload } from '../model/file-uploads';
import { ComposerAttachments } from './composer-attachments';

const uploading: ComposerUpload = {
  localId: 'a',
  name: 'video.mp4',
  size: 20 * 1024 * 1024,
  status: 'uploading',
  progress: 40,
};

describe('ComposerAttachments (UL-270)', () => {
  it('shows the percent and a progress bar while a file uploads', () => {
    renderWithIntl(<ComposerAttachments uploads={[uploading]} onRemove={vi.fn()} />);

    expect(screen.getByText('Uploading 40%')).toBeInTheDocument();
    const bar = screen.getByRole('progressbar', { name: 'Upload of video.mp4' });
    expect(bar).toHaveAttribute('aria-valuenow', '40');
  });

  it('removes a file with a button at least 24 px wide', async () => {
    const onRemove = vi.fn();
    renderWithIntl(<ComposerAttachments uploads={[uploading]} onRemove={onRemove} />);

    const remove = screen.getByRole('button', { name: /video\.mp4/ });
    expect(remove.className).toMatch(/size-9/);
    await userEvent.click(remove);
    expect(onRemove).toHaveBeenCalledWith('a');
  });

  it('drops the bar once the file is ready', () => {
    renderWithIntl(
      <ComposerAttachments
        uploads={[
          {
            localId: 'a',
            name: 'notes.txt',
            size: 5,
            status: 'ready',
            file: {
              id: '00000000-0000-7000-8000-00000000000f',
              channelId: '00000000-0000-7000-8000-000000000001',
              taskId: null,
              uploaderId: '00000000-0000-7000-8000-000000000002',
              name: 'notes.txt',
              size: 5,
              mime: 'text/plain',
              status: 'READY',
              createdAt: '2026-12-10T10:00:00.000Z',
            },
          },
        ]}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('Uploaded')).toBeInTheDocument();
  });
});

describe('ComposerAttachments, the line of failed files (UL-855)', () => {
  const refused = (localId: string): ComposerUpload => ({
    localId,
    name: `${localId}.exe`,
    size: 5,
    status: 'error',
    failure: { reason: 'type', code: 'file.type_not_allowed' },
  });
  const offline: ComposerUpload = {
    localId: 'c',
    name: 'c.txt',
    size: 5,
    status: 'error',
    failure: { reason: 'network' },
  };

  it('counts and names every failed file and gives each reason once', () => {
    renderWithIntl(
      <ComposerAttachments
        uploads={[uploading, refused('b'), offline, refused('d')]}
        onRemove={vi.fn()}
        compact
      />,
    );

    const line = screen.getByTestId('failed-files');
    expect(line).toHaveTextContent('Not uploaded (3 of 4): b.exe, c.txt, d.exe');
    expect(line.textContent.match(/Files of this type cannot be uploaded\./g)).toHaveLength(1);
    expect(line).toHaveTextContent('No connection. Check the network and retry.');
    // Each row has an alert of its own: the line must not be read out as well.
    expect(line).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getAllByRole('alert')).toHaveLength(3);
  });

  it('gives the longest wait of several rate limits, whatever their order', () => {
    const limited = (localId: string, seconds: number): ComposerUpload => ({
      localId,
      name: `${localId}.txt`,
      size: 5,
      status: 'error',
      failure: { reason: 'rate_limited', wait: startRateLimitWait(seconds * 1000) },
    });
    renderWithIntl(
      <ComposerAttachments
        uploads={[limited('a', 20), limited('b', 600), limited('c', -5)]}
        onRemove={vi.fn()}
        compact
      />,
    );

    const line = screen.getByTestId('failed-files');
    expect(line).toHaveTextContent('Retry in 10 min:');
    expect(line).not.toHaveTextContent('You can retry now');
  });

  it('is there only in the composer and only when a file failed', () => {
    const { unmount } = renderWithIntl(
      <ComposerAttachments uploads={[uploading]} onRemove={vi.fn()} compact />,
    );
    expect(screen.queryByTestId('failed-files')).not.toBeInTheDocument();
    unmount();

    // The task page: the list is not cut there.
    renderWithIntl(<ComposerAttachments uploads={[uploading, refused('b')]} onRemove={vi.fn()} />);
    expect(screen.queryByTestId('failed-files')).not.toBeInTheDocument();
    expect(screen.getByRole('list').className).not.toContain('overflow');
  });
});

const failedRow = (localId: string, waitMs?: number): ComposerUpload => ({
  localId,
  name: `${localId}.txt`,
  size: 5,
  status: 'error',
  failure:
    waitMs === undefined
      ? { reason: 'network' }
      : { reason: 'rate_limited', wait: startRateLimitWait(waitMs) },
});
const ready: ComposerUpload = {
  localId: 'a',
  name: 'a.txt',
  size: 5,
  status: 'ready',
  file: {
    id: '00000000-0000-7000-8000-00000000000f',
    channelId: '00000000-0000-7000-8000-000000000001',
    taskId: null,
    uploaderId: '00000000-0000-7000-8000-000000000002',
    name: 'a.txt',
    size: 5,
    mime: 'text/plain',
    status: 'READY',
    createdAt: '2026-12-10T10:00:00.000Z',
  },
};
const tooLarge: ComposerUpload = {
  localId: 'huge',
  name: 'huge.txt',
  size: 5,
  status: 'error',
  failure: { reason: 'too_large' },
};

describe.each([{ compact: false }, { compact: true }])(
  'ComposerAttachments, a double press on Retry (UL-863), compact: $compact',
  ({ compact }) => {
    let now = 0;
    beforeEach(() => {
      now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** Rows a and b failed; a retried row uploads again, like in the composer. */
    function setUp() {
      const onRetry = vi.fn<(localId: string) => void>();
      const onRemove = vi.fn<(localId: string) => void>();
      function List() {
        const [uploads, setUploads] = useState(() => [failedRow('a'), failedRow('b')]);
        const restart = (ids: string[]) => {
          setUploads((rows) =>
            rows.map((row) =>
              ids.includes(row.localId)
                ? { ...uploading, localId: row.localId, name: row.name }
                : row,
            ),
          );
        };
        return (
          <ComposerAttachments
            uploads={uploads}
            onRemove={onRemove}
            onRetry={(localId) => {
              onRetry(localId);
              restart([localId]);
            }}
            onRetryAll={() => {
              restart(['a', 'b']);
            }}
            compact={compact}
          />
        );
      }
      renderWithIntl(<List />);
      return { onRetry, onRemove };
    }
    /** A press at `down`, released at `up`; the page may handle it later. Keyboard: `detail` 0. */
    const press = (name: string, detail: number, down = now, up = down) => {
      const button = screen.getByRole('button', { name });
      const at = (event: Event, time: number) => {
        Object.defineProperty(event, 'timeStamp', { value: time });
        fireEvent(button, event);
      };
      if (detail > 0) at(createEvent.pointerDown(button), down);
      at(createEvent.click(button, { detail }), up);
    };

    it('removes neither this file nor its neighbour', () => {
      const { onRetry, onRemove } = setUp();
      press('Retry uploading a.txt', 1);
      now += 200;
      press('Remove a.txt', 2);
      press('Remove b.txt', 1);
      expect(onRetry).toHaveBeenCalledExactlyOnceWith('a');
      expect(onRemove).not.toHaveBeenCalled();

      now += 400;
      press('Remove a.txt', 1);
      expect(onRemove).toHaveBeenCalledExactlyOnceWith('a');
    });

    it('removes nothing when a busy page handles the second tap late', () => {
      const { onRemove } = setUp();
      press('Retry uploading a.txt', 1);
      now += 3000;
      press('Remove a.txt', 2, 1200);
      expect(onRemove).not.toHaveBeenCalled();
    });

    it('goes by the press on Remove, not by its release', () => {
      const { onRemove } = setUp();
      press('Retry uploading a.txt', 1);
      press('Remove a.txt', 1, now + 100, now + 600);
      expect(onRemove).not.toHaveBeenCalled();
    });

    // Retry all is in this list only in the composer.
    it.each(['Retry uploading a.txt', ...(compact ? ['Retry all'] : [])])(
      'counts from the release of a held "%s", when the rows change',
      (name) => {
        const { onRemove } = setUp();
        now = 1450;
        press(name, 1, 1000, 1450);
        press('Remove a.txt', 2, 1550);
        expect(onRemove).not.toHaveBeenCalled();
        press('Remove a.txt', 1, 1960);
        expect(onRemove).toHaveBeenCalledExactlyOnceWith('a');
      },
    );

    it('counts from the change of the rows when a busy page handles Retry late', () => {
      const { onRemove } = setUp();
      now = 3000;
      press('Retry uploading a.txt', 1, 1000);
      press('Remove a.txt', 1, 3100);
      expect(onRemove).not.toHaveBeenCalled();
    });

    it('keeps the second line of a row in every state', () => {
      const { rerender } = renderWithIntl(<span />);
      for (const upload of [uploading, failedRow('a'), ready]) {
        rerender(<ComposerAttachments uploads={[upload]} onRemove={vi.fn()} compact={compact} />);
        // jsdom has no layout: the height is kept by the element and its class.
        expect(screen.getByRole('listitem').children).toHaveLength(2);
        expect(screen.getByRole('listitem').lastElementChild).toHaveClass('min-h-5');
      }
      // The same live region in every state, or a screen reader does not hear "Uploaded".
      const status = screen.getByRole('status');
      expect(status).toHaveTextContent('Uploaded');
      rerender(<ComposerAttachments uploads={[uploading]} onRemove={vi.fn()} compact={compact} />);
      expect(screen.getByRole('status')).toHaveTextContent('Uploading 40%');
    });

    it.each(['dragged off the button', 'turned into a scroll'])(
      'forgets a press that was %s',
      (how) => {
        const { onRemove } = setUp();
        press('Retry uploading a.txt', 1);
        const at = (event: Event, time: number) => {
          Object.defineProperty(event, 'timeStamp', { value: time });
          return event;
        };
        const remove = screen.getByRole('button', { name: 'Remove a.txt' });
        const down = how === 'turned into a scroll' ? remove : screen.getByText('a.txt');
        fireEvent(down, at(createEvent.pointerDown(down), 1200));
        if (down === remove) fireEvent(down, at(createEvent.pointerCancel(down), 1250));
        // A click with no press of its own goes by its own time, not by that old press.
        fireEvent(remove, at(createEvent.click(remove, { detail: 1 }), 5000));
        expect(onRemove).toHaveBeenCalledExactlyOnceWith('a');
      },
    );

    it('takes the time of the click when the press began outside the list', () => {
      const { onRemove } = setUp();
      press('Retry uploading a.txt', 1);
      // A finger beside the button, or a screen reader: a click without a press in the list.
      const click = (time: number) => {
        const button = screen.getByRole('button', { name: 'Remove a.txt' });
        const event = createEvent.click(button, { detail: 1 });
        Object.defineProperty(event, 'timeStamp', { value: time });
        fireEvent(button, event);
      };
      click(1200);
      expect(onRemove).not.toHaveBeenCalled();
      click(1600);
      expect(onRemove).toHaveBeenCalledExactlyOnceWith('a');
    });

    it.runIf(compact)('removes nothing after Retry all either', () => {
      const { onRemove } = setUp();
      press('Retry all', 1);
      now += 200;
      press('Remove b.txt', 2);
      expect(onRemove).not.toHaveBeenCalled();
    });

    it('does not delay the keyboard', () => {
      const { onRemove } = setUp();
      press('Retry uploading a.txt', 1);
      press('Remove a.txt', 0);
      expect(onRemove).toHaveBeenCalledExactlyOnceWith('a');
    });

    it('keeps Remove the last button of the row, with Retry right before it', () => {
      setUp();
      const names = () =>
        within(screen.getAllByRole('listitem')[0]!)
          .getAllByRole('button')
          .map((button) => button.getAttribute('aria-label'));
      expect(names()).toEqual(['Retry uploading a.txt', 'Remove a.txt']);
      press('Retry uploading a.txt', 1);
      expect(names()).toEqual(['Remove a.txt']);
    });
  },
);

describe('ComposerAttachments, Retry all and the wait (UL-867)', () => {
  const NOW = new Date('2026-12-22T10:00:00.000Z').getTime();
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const show = (uploads: ComposerUpload[], locale: 'en' | 'ru' = 'en') =>
    renderWithIntl(
      <ComposerAttachments
        uploads={uploads}
        onRemove={vi.fn()}
        onRetry={vi.fn()}
        onRetryAll={vi.fn()}
        compact
      />,
      { locale },
    );
  const retryAll = () => screen.queryByRole('button', { name: /^Retry all/ });

  it('is offered only when a retry can help two files', () => {
    show([failedRow('a'), tooLarge]);
    expect(retryAll()).toBeNull();
  });

  it('waits while a rate limit holds every file', () => {
    show([failedRow('a', 40_000), failedRow('b', 30_000)]);
    expect(retryAll()).toBeDisabled();
    // The texts around it may be cut on a phone.
    expect(retryAll()).toHaveTextContent('In 30 s');
    expect(retryAll()).toHaveAccessibleName('Retry all. In 30 s');
    act(() => {
      vi.advanceTimersByTime(31_000);
    });
    expect(retryAll()).toBeEnabled();
    expect(retryAll()).toHaveTextContent(/^Retry all$/);
    expect(retryAll()).toHaveAccessibleName('Retry all');
  });

  it('names the wait before the other reasons under the list', () => {
    show([tooLarge, failedRow('a', 3_400_000)]);
    expect(screen.getByTestId('failed-files').lastElementChild?.lastElementChild).toHaveTextContent(
      /^Retry in 57 min/,
    );
  });

  it('leaves the count and the names more room beside Retry all', () => {
    show([failedRow('a'), failedRow('b')]);
    expect(screen.getByTestId('failed-files')).toHaveTextContent(
      /^Not uploaded \(2 of 2\): a.txt, b.txt/,
    );
  });

  it('is enabled when one of the files need not wait', () => {
    show([failedRow('a', 30_000), failedRow('b')]);
    expect(retryAll()).toBeEnabled();
  });

  it.each([
    [3_400_000, 'en', 'Retry in 57 min:'],
    [3_400_000, 'ru', 'Повтор через 57 мин:'],
    [45_000, 'ru', 'Повтор через 45 с:'],
    [60_001, 'en', 'Retry in 2 min:'],
    [60_000, 'en', 'Retry in 60 s:'],
    [45_000, 'en', 'Retry in 45 s:'],
  ] as const)('names a wait of %i ms in %s', (wait, locale, text) => {
    show([failedRow('a', wait)], locale);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
  });

  it('counts a long wait down to the end', () => {
    show([failedRow('a', 3_400_000)]);
    const retry = screen.getByRole('button', { name: 'Retry uploading a.txt' });
    act(() => {
      vi.advanceTimersByTime(3_340_000);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Retry in 60 s:');
    act(() => {
      vi.advanceTimersByTime(55_000);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Retry in 5 s:');
    expect(retry).toBeDisabled();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(retry).toBeEnabled();
  });

  it('tells the alert the starting number once, and counts for the eyes only (UL-419)', () => {
    show([failedRow('a', 45_000)]);
    const alert = screen.getByRole('alert');
    const said = alert.querySelector('.sr-only');
    const count = alert.querySelector('[aria-hidden]');
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(count).toHaveTextContent('Retry in 40 s:');
    expect(said).toHaveTextContent('Retry in 45 s:');
    act(() => {
      vi.advanceTimersByTime(41_000);
    });
    expect(alert).toHaveTextContent(/^Too many uploads. You can retry now.$/);
  });

  it('keeps one line under a single file in every state', () => {
    const { rerender } = show([{ ...uploading, localId: 'a' }]);
    const list = (upload: ComposerUpload) => (
      <ComposerAttachments uploads={[upload]} onRemove={vi.fn()} onRetry={vi.fn()} compact />
    );
    // jsdom has no layout: the place is kept by an element that is there and is one line high.
    expect(screen.getByTestId('uploading-files')).toHaveClass('truncate');
    rerender(list(failedRow('a')));
    const [names, reasons] = screen.getByTestId('failed-files').lastElementChild!.children;
    expect(names).toHaveClass('truncate');
    expect(reasons).toHaveClass('hidden');
    rerender(list(ready));
    expect(screen.getByTestId('uploading-files')).toHaveClass('invisible');
  });

  it('says under the list that Send waits, also for one file', () => {
    show([failedRow('a')]);
    expect(screen.getByTestId('failed-files')).toHaveTextContent(
      'Send waits. Not uploaded (1 of 1): a.txt',
    );
  });
});
