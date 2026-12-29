/** How close to the end (px) still counts as "reading the newest messages". */
const AT_BOTTOM_SLACK_PX = 48;
/** How long after the feed was sent to its end, or its rows grew, the list may correct its offset. */
const SETTLE_MS = 300;
/** How long after the reader's input a scroll is still theirs: a smooth one takes many frames. */
const READER_SCROLL_MS = 1_000;
const SCROLL_DOWN_KEYS = new Set(['ArrowDown', 'End', 'PageDown']);
const SCROLL_UP_KEYS = new Set(['ArrowUp', 'Home', 'PageUp']);

/** Input that starts a scroll of the user's own: it ends the restoring of the reading position. */
export const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

interface FeedSize {
  list: HTMLElement;
  content: number;
  viewport: number;
}

function measureFeed(list: HTMLElement): FeedSize {
  return { list, content: list.scrollHeight, viewport: list.clientHeight };
}

function gapOf(list: HTMLElement): number {
  return list.scrollHeight - list.scrollTop - list.clientHeight;
}

export function isAtBottom(list: HTMLElement): boolean {
  return gapOf(list) <= AT_BOTTOM_SLACK_PX;
}

export function scrollToEnd(list: HTMLElement): void {
  list.scrollBy({ top: list.scrollHeight - list.clientHeight - list.scrollTop });
}

/** Whether the end of message `seq` is on screen, or as near as counts as the end of the feed. */
export function showsEndOf(list: HTMLElement, seq: string): boolean {
  const row = list.querySelector(`[data-message-seq="${seq}"]`);
  if (!row) return false;
  const below = row.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom;
  return below <= AT_BOTTOM_SLACK_PX;
}

/**
 * Reports the scrolls the list makes itself. Virtuoso, and this feed at its end, move the offset
 * only through these two methods; a wheel, a scrollbar, a find in the page or a screen reader never
 * calls them. The restoring of a reading position sets `scrollTop`, but away from the end, where a
 * scroll of the reader's changes nothing.
 *
 * `scrollTo` is what `scrollToIndex` ends in. Virtuoso calls it again when rows are measured within
 * 150 ms and has no way to cancel that, so `allowsScrollTo` can refuse it.
 */
function watchListScrolls(
  list: HTMLElement,
  allowsScrollTo: () => boolean,
  onListScroll: (method: 'scrollTo' | 'scrollBy') => void,
): void {
  for (const method of ['scrollTo', 'scrollBy'] as const) {
    if (!(method in list)) continue; // jsdom
    const scroll = list[method].bind(list) as (...args: unknown[]) => void;
    Object.defineProperty(list, method, {
      configurable: true,
      writable: true,
      value: (...args: unknown[]) => {
        if (method === 'scrollTo' && !allowsScrollTo()) return;
        scroll(...args);
        onListScroll(method);
      },
    });
  }
}

export type FeedFollow = ReturnType<typeof createFeedFollow>;

/**
 * Whether the feed goes along with new messages, and whose a scroll of it was: the reader's, the
 * list's own, or only a change of its size.
 */
export function createFeedFollow() {
  /** The place the reader chose, not the one a new message pushed the content to. */
  let place: 'following' | 'left' = 'following';
  /** How far from its end the reader left the feed; `null` when a jump took it away. */
  let leftGap: number | null = null;
  /** Whether the feed has been further from its end than the slack since it was left. */
  let wentFar = false;
  /** The offset the reader was last seen at, or the list last moved to. */
  let knownTop = 0;
  /** The size of the feed at that moment. */
  let knownSize: FeedSize | null = null;
  /** Where the feed ended before its size last changed: a cut offset lands exactly there. */
  let previousEnd = -1;
  /** The size of the feed at its last scroll, and when the height of its rows last changed. */
  let sizeAtScroll: FeedSize | null = null;
  let resizedAt = Number.NEGATIVE_INFINITY;
  /** When the feed was last sent to its end. */
  let followedAt = Number.NEGATIVE_INFINITY;
  /** When the list was mounted: until its own first scroll it cannot be sent anywhere. */
  let mountedAt = Number.NEGATIVE_INFINITY;
  /** When the reader last touched the feed. */
  let inputAt = Number.NEGATIVE_INFINITY;
  /**
   * When input of the reader's last asked to scroll up. Its scroll can still be to come, or on its
   * way; one without any input (a find in the page, a screen reader) is told by its scroll event.
   */
  let leavingAt = Number.NEGATIVE_INFINITY;
  /**
   * The last scroll the feed asked the list for: the list may repeat it, unless a scroll up of the
   * reader's has overtaken it. The scroll a list opens with is not one of these and always goes
   * through, also when the wheel still turns from the channel before.
   */
  let askedScroll: 'none' | 'repeats' | 'overtaken' = 'none';
  /**
   * The list is still opening on the message of a link or a pin: by estimated heights it can stand
   * at its end for a moment, and following the end from there would lose the message.
   */
  let openingOnTarget = false;
  /** Cancels the second step of a follow that has not run yet. */
  let pendingFollow: (() => void) | null = null;
  /** The last finger position of a touch. */
  let touchY: number | undefined;

  const isLeaving = () => performance.now() - leavingAt < READER_SCROLL_MS;

  const forgetInput = () => {
    inputAt = Number.NEGATIVE_INFINITY;
    leavingAt = Number.NEGATIVE_INFINITY;
  };

  const overtakeListScroll = () => {
    if (askedScroll === 'repeats') askedScroll = 'overtaken';
  };

  const noteSize = (list: HTMLElement) => {
    const next = measureFeed(list);
    if (
      knownSize?.list === list &&
      knownSize.content - knownSize.viewport !== next.content - next.viewport
    ) {
      previousEnd = knownSize.content - knownSize.viewport;
    }
    knownSize = next;
  };

  /**
   * Whether the feed only lost height at its end: by its height before, it still stands there. The
   * unread bar or a growing composer takes more than the slack, and the browser cuts the offset
   * when rows turn out shorter in the same frame, so the feed can look scrolled up. A scroll up of
   * the reader's wins: with other input just before (a scrollbar, a click) the offset must be
   * at that end, up to rounding.
   */
  const onlyLostHeight = (list: HTMLElement): boolean => {
    if (knownSize?.list !== list || knownSize.viewport <= list.clientHeight || isLeaving())
      return false;
    const byReader = performance.now() - inputAt < READER_SCROLL_MS;
    const gapBefore = list.scrollHeight - list.scrollTop - knownSize.viewport;
    return byReader ? gapBefore < 1 : gapBefore <= AT_BOTTOM_SLACK_PX;
  };

  const leaveEnd = () => {
    place = 'left';
    leftGap = null;
    wentFar = true;
  };

  /**
   * Whether a feed that was left is at its end again. Near it is enough for a reader who comes back
   * from further away; one who went up less than that is back only at the very end, so a finger or a
   * wheel that trembles does not take a small step back.
   */
  const isBackAtEnd = (list: HTMLElement): boolean => {
    const gap = gapOf(list);
    if (gap > AT_BOTTOM_SLACK_PX) return false;
    return wentFar || (gap < 1 && (leftGap === null || gap < leftGap));
  };

  /**
   * Notes a scroll of the reader's since the offset was last known: up, they have left the end. With
   * their input behind it any step counts, without it only one that leads away from the end.
   */
  const noteReaderScroll = (list: HTMLElement) => {
    const known = knownTop;
    knownTop = list.scrollTop;
    const size = knownSize;
    const lostHeight = onlyLostHeight(list);
    noteSize(list);
    const gap = gapOf(list);
    const up = known - list.scrollTop;
    // Content that got shorter moves the offset up too: the old one lies beyond the end then.
    const cutOff = known > list.scrollHeight - list.clientHeight + 1;
    const byInput = isLeaving() || performance.now() - inputAt < READER_SCROLL_MS;
    const goesUp = byInput ? up >= 1 && gap >= 1 : up > 0 && !cutOff && !isAtBottom(list);
    if (goesUp && !lostHeight) {
      place = 'left';
      leftGap = gap;
      wentFar = gap > AT_BOTTOM_SLACK_PX;
      // Content that got shorter and grew again can look the same, and the list's repeat puts that
      // right. So only a scroll in a feed of the same size counts here, and not one to where the
      // feed ended before: a page that drops an old row for a new one goes back and forth.
      if (
        size?.content === list.scrollHeight &&
        size.viewport === list.clientHeight &&
        Math.abs(list.scrollTop - previousEnd) > 1
      ) {
        overtakeListScroll();
      }
      pendingFollow?.();
      return;
    }
    wentFar ||= gap > AT_BOTTOM_SLACK_PX;
    if (up < 0 && isAtBottom(list)) leavingAt = Number.NEGATIVE_INFINITY;
  };

  /**
   * A scroll event of the feed. Messages in a burst, or the unread bar taking its height, leave the
   * feed short of its end for a moment, and Virtuoso corrects its offset by sizes that are already
   * old, up as well as down. The reader did not leave the end then: they touched nothing, and the
   * feed is still settling; `toEnd` sends it back. Any other scroll (a find in the page, a screen
   * reader) is the reader's, with no input to tell it by: the list did not make it.
   */
  const scrolled = (list: HTMLElement, toEnd: () => void) => {
    const before = sizeAtScroll;
    sizeAtScroll = measureFeed(list);
    const now = performance.now();
    const lostHeight = onlyLostHeight(list);
    noteReaderScroll(list);
    if (openingOnTarget) {
      leaveEnd();
      return;
    }
    if (place === 'left') {
      if (!isBackAtEnd(list)) return;
      place = 'following';
      // The input that brought the reader to the end does not explain the scrolls after it. While
      // the feed is being followed, it was the list that came back, and the reader may be leaving.
      if (now - followedAt >= SETTLE_MS) forgetInput();
      return;
    }
    // A message can grow with no scroll to tell it by, so an old change of size says nothing.
    const resized =
      now - resizedAt < SETTLE_MS &&
      before?.list === list &&
      (before.content !== list.scrollHeight || before.viewport !== list.clientHeight);
    const settling = resized || now - followedAt < SETTLE_MS;
    const byReader = now - inputAt < READER_SCROLL_MS;
    if (!lostHeight && (byReader || isLeaving() || !settling)) {
      if (!isAtBottom(list)) leaveEnd();
      return;
    }
    // To the very end, not just near it: a scroll animation still running can stop in between. Only
    // through the list itself: it corrects its own offset when a full page drops its oldest row, and
    // would undo any other scroll in every frame.
    if (gapOf(list) > 1) {
      followedAt = now;
      toEnd();
    }
  };

  return {
    isFollowing: () => place === 'following',
    isLeaving,
    /** The feed stands at its newest end, or is on its way there: new messages are followed. */
    follow: () => {
      place = 'following';
    },
    /** The feed goes to another place than its end: its scroll would look like the list settling. */
    leave: leaveEnd,
    isBackAtEnd,
    /** Whether the reader took the feed away from its end, not a jump. */
    leftByReader: () => place === 'left' && leftGap !== null,
    /** The feed has been moved by a jump: where it stands now says whether it left the end. */
    standAt: (list: HTMLElement) => {
      if (!isAtBottom(list)) leaveEnd();
      else if (place === 'left' && isBackAtEnd(list)) place = 'following';
    },
    isOpeningOnTarget: () => openingOnTarget,
    endOpening: () => {
      openingOnTarget = false;
    },
    /** When a list that has just been mounted, or whose rows have changed, has settled. */
    settledAt: () => Math.max(resizedAt, mountedAt) + SETTLE_MS,
    /**
     * What the reader did before no longer explains the scrolls of the feed: they asked for its end
     * (an own message, the "new messages" button).
     */
    forgetInput,
    forgetLeaving: () => {
      leavingAt = Number.NEGATIVE_INFINITY;
    },
    /** A new list: what happened in the one before (another channel's) does not explain its scrolls. */
    mounted: (list: HTMLElement, onTarget: boolean, opensAtEnd: () => boolean) => {
      const noteTop = () => {
        knownTop = list.scrollTop;
        noteSize(list);
      };
      noteTop();
      openingOnTarget = onTarget;
      if (openingOnTarget) leaveEnd();
      mountedAt = performance.now();
      askedScroll = 'none';
      followedAt = Number.NEGATIVE_INFINITY;
      forgetInput();
      watchListScrolls(
        list,
        () => askedScroll !== 'overtaken',
        (method) => {
          noteTop();
          // The list opens by estimated heights: its rows can grow, and the unread bar can come,
          // before the scroll event tells of it. The reader has not left the end then.
          const opening = method === 'scrollTo' && askedScroll === 'none';
          if (opening && opensAtEnd()) followedAt = performance.now();
        },
      );
    },
    /** The feed asks the list for a scroll, which the list may repeat. */
    asksForScroll: () => {
      askedScroll = 'repeats';
    },
    /** The feed has just been sent to its end. */
    sentToEnd: (list: HTMLElement | null) => {
      place = 'following';
      sizeAtScroll = list && measureFeed(list);
      // When a dropped old row was taller than the new one, the browser itself moved the offset up to
      // the new end, and its scroll event is still to come: by then the next row may stand below.
      if (list) knownTop = Math.min(knownTop, list.scrollTop);
      followedAt = performance.now();
    },
    /** The second step of a follow is to come; `cancel` takes it back. */
    followPending: (cancel: () => void) => {
      pendingFollow = cancel;
    },
    cancelPendingFollow: () => {
      pendingFollow?.();
    },
    scrolled,
    /** The rows have another height. */
    rowsResized: (list: HTMLElement | null) => {
      resizedAt = performance.now();
      if (list) noteReaderScroll(list);
    },
    /**
     * The feed itself has another height, and nothing scrolls then: a reader at the end must not
     * lose the last message.
     */
    viewportResized: (list: HTMLElement) => {
      if (place === 'left' || isLeaving()) {
        // This height explains no later scroll (`onlyLostHeight`).
        noteSize(list);
        return;
      }
      followedAt = performance.now();
      scrollToEnd(list);
    },
    /** A focus took the feed away from its end: that explains the scroll. */
    focusMoved: () => {
      inputAt = performance.now();
      leavingAt = performance.now();
    },
    /** Input of the reader's in the feed. */
    input: (list: HTMLElement, event: Event) => {
      openingOnTarget = false;
      // No `instanceof TouchEvent`: desktop Safari does not have it.
      const y = 'touches' in event ? (event as TouchEvent).touches[0]?.clientY : undefined;
      const fingerUp = event.type === 'touchmove' && Number(y) < Number(touchY);
      const fingerDown = event.type === 'touchmove' && Number(y) > Number(touchY);
      touchY = y;
      // Input downwards cannot leave the end, and takes back the one upwards before it.
      const down =
        fingerUp ||
        (event instanceof WheelEvent && event.deltaY > 0) ||
        (event instanceof KeyboardEvent && SCROLL_DOWN_KEYS.has(event.key));
      inputAt = down ? Number.NEGATIVE_INFINITY : performance.now();
      // Its scroll comes a frame later or more. In a feed shorter than its viewport none comes.
      const up =
        (event instanceof WheelEvent && event.deltaY < 0) ||
        fingerDown ||
        (event instanceof KeyboardEvent && SCROLL_UP_KEYS.has(event.key));
      if (down) {
        leavingAt = Number.NEGATIVE_INFINITY;
      } else if (up && list.scrollHeight > list.clientHeight) {
        leavingAt = performance.now();
        overtakeListScroll();
      }
    },
  };
}
