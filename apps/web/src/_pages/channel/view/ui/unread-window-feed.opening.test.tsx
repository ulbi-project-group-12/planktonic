import { act, screen } from '@testing-library/react';
import type { VirtuosoProps } from 'react-virtuoso';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import type { UnreadWindowQuery } from '../model/unread-window';
import { UnreadWindowFeed } from './unread-window-feed';

/** What the feed gave its list last. */
const given = vi.hoisted((): { props: VirtuosoProps<unknown, unknown> } => ({ props: {} }));

vi.mock('react-virtuoso', async (importOriginal) => {
  const { useEffect, useRef } = await import('react');
  return {
    ...(await importOriginal<typeof import('react-virtuoso')>()),
    Virtuoso: (props: VirtuosoProps<unknown, unknown>) => {
      given.props = props;
      const listRef = useRef<HTMLDivElement>(null);
      const { scrollerRef } = props;
      useEffect(() => {
        scrollerRef?.(listRef.current);
        return () => {
          scrollerRef?.(null);
        };
      }, [scrollerRef]);
      return (
        <div role="log" ref={listRef}>
          <div data-item-index="1">row</div>
        </div>
      );
    },
  };
});

const message = (seq: number) => ({
  id: `m${String(seq)}`,
  seq: String(seq),
  channelId: 'c',
  authorId: 'a',
  clientMsgId: `k${String(seq)}`,
  body: 'text',
  createdAt: new Date(seq * 60_000).toISOString(),
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
});

/** Every message up to the newest one has been loaded. */
const feed = {
  data: { messages: [1, 2, 3].map(message) },
  hasNextPage: false,
  isFetching: false,
} as unknown as UnreadWindowQuery;

describe('UnreadWindowFeed: a list that is still opening (UL-865)', () => {
  let runFrame = () => {};
  beforeEach(() => {
    let frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames[id - 1] = () => {};
    });
    runFrame = () => {
      const due = frames;
      frames = [];
      act(() => {
        for (const frame of due) frame(0);
      });
    };
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setup() {
    const onLeave = vi.fn();
    renderWithApi(
      <UnreadWindowFeed
        channelId="c"
        aroundSeq="1"
        feed={feed}
        currentUserId={undefined}
        renderRow={() => null}
        scrollerRef={() => {}}
        onLeave={onLeave}
      />,
    );
    const list = screen.getByRole('log');
    const tell = (atBottom: boolean) => {
      act(() => {
        given.props.atBottomStateChange?.(atBottom);
      });
    };
    return { onLeave, list, tell };
  }
  const height = (value: number) =>
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(value);

  it('hands over to the live feed at the end', () => {
    height(300);
    const { onLeave, tell } = setup();
    tell(true);
    expect(onLeave).toHaveBeenCalledWith('3');
  });

  it('is not taken for one at its end, however long it opens', () => {
    height(300);
    const { onLeave, list, tell } = setup();
    list.style.visibility = 'hidden';
    tell(true);
    for (let frame = 0; frame < 50; frame += 1) runFrame();
    height(2_000);
    list.style.visibility = 'visible';
    runFrame();
    runFrame();
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('hands over once it has opened at its end', () => {
    height(300);
    const { onLeave, list, tell } = setup();
    list.style.visibility = 'hidden';
    tell(true);
    runFrame();
    expect(onLeave).not.toHaveBeenCalled();
    list.style.visibility = 'visible';
    runFrame();
    expect(onLeave).toHaveBeenCalledWith('3');
  });

  it('is not left after the list has told that it is not at its end', () => {
    height(300);
    const { onLeave, list, tell } = setup();
    list.style.visibility = 'hidden';
    tell(true);
    tell(false);
    list.style.visibility = 'visible';
    runFrame();
    expect(onLeave).not.toHaveBeenCalled();
  });
});
