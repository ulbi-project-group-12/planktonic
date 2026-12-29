/** How close to the end (px) still counts as "reading the newest messages". */
const AT_BOTTOM_SLACK_PX = 48;
/** How long after the feed was sent to its end, or its rows grew, the list may correct its offset. */
const SETTLE_MS = 300;
/** How long after the reader's input a scroll is still theirs: a smooth one takes many frames. */
const READER_SCROLL_MS = 1_000;
/** How far (px) a pressed mouse moves before it selects text, which scrolls the feed at its edges. */
const SELECT_AFTER_PX = 4;
const SCROLL_DOWN_KEYS = new Set(['ArrowDown', 'End', 'PageDown']);
const SCROLL_UP_KEYS = new Set(['ArrowUp', 'Home', 'PageUp']);

interface FeedSize {
  list: HTMLElement;
  content: number;
  viewport: number;
}

function measureFeed(list: HTMLElement): FeedSize {
  return { list, content: list.scrollHeight, viewport: list.clientHeight };
}

/** Whether the target of a key is a field: there a space is only typed. */
function isField(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable="true"]') !== null
  );
}

/** Where a key scrolls the feed to; `null` for one that does not, like Tab or Enter. */
function keyDirection({ key, shiftKey, target }: KeyboardEvent): 'up' | 'down' | null {
  if (key === ' ' && !isField(target)) return shiftKey ? 'up' : 'down';
  if (SCROLL_UP_KEYS.has(key)) return 'up';
  return SCROLL_DOWN_KEYS.has(key) ? 'down' : null;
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
 * list's own, or only a change of its size. The feed is in one of three states:
 * - `following`: it stands at its end, and new messages take it along;
 * - `held`: a finger is on it, its scrollbar is pressed or text is being selected. It makes no scroll
 *   of its own then. Let go, it is where the reader has brought it: `following` or `left`;
 * - `left`: the reader or a jump took it away from its end. It follows again once it is back there,
 *   the reader asks for the newest messages or sends one. Time alone never brings it back.
 */
export function createFeedFollow() {
  /** The place the reader chose, not the one a new message pushed the content to. */
  let place: 'following' | 'left' = 'following';
  /**
   * What holds the feed, over its place: fingers, by the elements they touched, and the mouse. `gap`
   * is how far from its end the feed was then, `cutShort` that it was on its way there.
   */
  let hold: { gap: number; cutShort: boolean } | null = null;
  const touched = new Set<EventTarget>();
  let mouseHolds = false;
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
  /** When input of the reader's that can scroll the feed either way last came. */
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
  /** Told of input that scrolls the feed; `down` when it can only bring the reader to its end. */
  const inputListeners = new Set<(down: boolean) => void>();
  let lookTimer: ReturnType<typeof setTimeout> | undefined;
  /** Sends a feed that is followed, and has fallen short of its end, back there. */
  let catchUp: ((behind: boolean) => void) | null = null;

  const isLeaving = () => performance.now() - leavingAt < READER_SCROLL_MS;

  const forgetInput = () => {
    inputAt = Number.NEGATIVE_INFINITY;
    leavingAt = Number.NEGATIVE_INFINITY;
  };

  /**
   * Nothing follows while a scroll of the reader's can still come. If none has (a wheel over a block
   * that scrolls by itself, a key in a field), the feed goes on, also when no message comes.
   */
  const lookLater = (list: HTMLElement) => {
    clearTimeout(lookTimer);
    lookTimer = setTimeout(() => {
      if (place === 'following' && !hold && !isLeaving()) catchUp?.(!isAtBottom(list));
    }, READER_SCROLL_MS + 50);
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
   * the reader's wins: with other input just before (the scrollbar) the offset must be at that
   * end, up to rounding.
   */
  const onlyLostHeight = (list: HTMLElement): boolean => {
    if (knownSize?.list !== list || knownSize.viewport <= list.clientHeight || isLeaving())
      return false;
    const byReader = mouseHolds || performance.now() - inputAt < READER_SCROLL_MS;
    const gapBefore = list.scrollHeight - list.scrollTop - knownSize.viewport;
    return byReader ? gapBefore < 1 : gapBefore <= AT_BOTTOM_SLACK_PX;
  };

  const leaveEnd = () => {
    place = 'left';
    leftGap = null;
    wentFar = true;
  };

  const leftByScroll = (list: HTMLElement) => {
    place = 'left';
    leftGap = gapOf(list);
    wentFar = leftGap > AT_BOTTOM_SLACK_PX;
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
    // The scrollbar and a selection send no input of their own. A finger does.
    const byInput = isLeaving() || mouseHolds || performance.now() - inputAt < READER_SCROLL_MS;
    const goesUp = byInput ? up >= 1 && gap >= 1 : up > 0 && !cutOff && !isAtBottom(list);
    if (goesUp && !lostHeight) {
      leftByScroll(list);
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
   * feed is still settling; `toEnd` sends it back. Any other scroll up (a find in the page, a screen
   * reader) is the reader's, with no input to tell it by: the list did not make it.
   */
  const scrolled = (list: HTMLElement, toEnd: () => void) => {
    const before = sizeAtScroll;
    sizeAtScroll = measureFeed(list);
    const now = performance.now();
    const lostHeight = onlyLostHeight(list);
    // At the very top a feed longer than its viewport has not been at its end, whatever was known.
    const moved = list.scrollTop !== knownTop || list.scrollTop === 0;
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
    if (hold) return;
    // A message can grow with no scroll to tell it by, so an old change of size says nothing.
    const resized =
      now - resizedAt < SETTLE_MS &&
      before?.list === list &&
      (before.content !== list.scrollHeight || before.viewport !== list.clientHeight);
    const settling = resized || now - followedAt < SETTLE_MS;
    const byReader = now - inputAt < READER_SCROLL_MS;
    if (!lostHeight) {
      const byInput = byReader || isLeaving();
      const isFar = !isAtBottom(list);
      if (isFar && moved && (byInput || !settling)) {
        leftByScroll(list);
        return;
      }
      // The scroll of that input is still to come, or it was a small one without input. A feed that
      // is far from its end and has not moved has only grown.
      if (byInput || (!settling && !isFar)) return;
    }
    // To the very end, not just near it: a scroll animation still running can stop in between. Only
    // through the list itself: it corrects its own offset when a full page drops its oldest row, and
    // would undo any other scroll in every frame.
    if (gapOf(list) > 1) {
      followedAt = now;
      toEnd();
    }
  };

  const letGo = () => {
    hold = null;
    touched.clear();
    mouseHolds = false;
  };

  /** Told that a finger or the mouse has let go: the feed goes on once nothing holds it. */
  const release = (list: HTMLElement) => {
    if (!hold || touched.size > 0 || mouseHolds) return;
    const { gap, cutShort } = hold;
    hold = null;
    if (place === 'left') {
      catchUp?.(false);
      return;
    }
    // A fling: the scroll of a finger that has left the feed is still to come.
    if (isLeaving()) {
      lookLater(list);
      return;
    }
    // A step up without input before the hold stays where it is.
    const now = gapOf(list);
    catchUp?.(now > AT_BOTTOM_SLACK_PX || now > gap + 1 || (cutShort && now > 1));
  };

  return {
    state: (): 'following' | 'held' | 'left' => (hold ? 'held' : place),
    isFollowing: () => place === 'following' && !hold,
    /** Whether the feed is away from its end by the reader's choice or a jump, held or not. */
    hasLeft: () => place === 'left',
    isHeld: () => hold !== null,
    /** Ends a hold whose end has got lost: the reader asks for another place. */
    letGo,
    isLeaving,
    /** The feed stands at its newest end, or is on its way there: new messages are followed. */
    follow: () => {
      place = 'following';
    },
    /** The feed goes to another place than its end: its scroll would look like the list settling. */
    leave: () => {
      letGo();
      leaveEnd();
    },
    isBackAtEnd,
    /** Whether messages stand below that the feed will not go to by itself: a button leads there. */
    isAway: (list: HTMLElement) =>
      (place === 'left' || hold !== null) && !openingOnTarget && !isAtBottom(list),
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
      if (openingOnTarget || !opensAtEnd()) leaveEnd();
      mountedAt = performance.now();
      askedScroll = 'none';
      followedAt = Number.NEGATIVE_INFINITY;
      forgetInput();
      letGo();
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
    /** The page itself has moved the feed, to keep its rows where they are on the screen. */
    keptInPlace: (list: HTMLElement) => {
      knownTop = list.scrollTop;
    },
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
      if (place === 'left' || hold || isLeaving()) {
        // This height explains no later scroll (`onlyLostHeight`).
        noteSize(list);
        return;
      }
      followedAt = performance.now();
      scrollToEnd(list);
    },
    /** The focus went to `list` or into it. Only one that took it up from its end explains a scroll. */
    focusMoved: (list: HTMLElement) => {
      if (isAtBottom(list) || list.scrollTop >= knownTop) return;
      leavingAt = performance.now();
      lookLater(list);
    },
    /** Calls `listener` at input that scrolls or holds the feed; returns the way to stop. */
    onInput: (listener: (down: boolean) => void) => {
      inputListeners.add(listener);
      return () => {
        inputListeners.delete(listener);
      };
    },
    /**
     * Listens to the reader's input in the feed. A press on a message or in its menu, a key that
     * does not scroll and a zoom are none. `onFree` is called when nothing of the reader's keeps a
     * followed feed any more; `behind` tells whether it is away from its end then.
     */
    listen: (list: HTMLElement, onFree: (behind: boolean) => void) => {
      catchUp = onFree;
      const listeners = new AbortController();
      const options = { passive: true, signal: listeners.signal };
      const noteInput = (direction: 'up' | 'down' | 'any') => {
        openingOnTarget = false;
        if (direction === 'down') {
          // It cannot leave the end, and takes back the one upwards before it.
          forgetInput();
        } else if (direction === 'any') {
          inputAt = performance.now();
          lookLater(list);
        } else if (list.scrollHeight > list.clientHeight) {
          // Its scroll comes a frame later or more. In a feed shorter than its viewport none comes.
          leavingAt = performance.now();
          overtakeListScroll();
          lookLater(list);
        }
        for (const listener of inputListeners) listener(direction === 'down');
      };
      const startHold = () => {
        if (hold) return;
        openingOnTarget = false;
        const onItsWay = askedScroll === 'repeats' && performance.now() - followedAt < SETTLE_MS;
        hold = { gap: gapOf(list), cutShort: onItsWay };
        // Neither the list's repeat nor the second step of a follow runs under the reader's hand.
        overtakeListScroll();
        for (const listener of inputListeners) listener(false);
      };
      /** The last scroll of a hold can still have its event to come. */
      const noteLastScroll = () => {
        if (hold) noteReaderScroll(list);
      };
      list.addEventListener(
        'wheel',
        (event) => {
          // With Ctrl, or two fingers on a touchpad, it zooms the page.
          if (event.deltaY !== 0 && !event.ctrlKey) noteInput(event.deltaY < 0 ? 'up' : 'down');
        },
        options,
      );
      list.addEventListener(
        'keydown',
        (event) => {
          const direction = keyDirection(event);
          if (direction) noteInput(direction);
        },
        options,
      );
      /** Where the main button went down on a message. */
      let press: { x: number; y: number } | null = null;
      const endMouse = () => {
        press = null;
        if (!mouseHolds) return;
        noteLastScroll();
        mouseHolds = false;
        release(list);
      };
      list.addEventListener(
        'pointerdown',
        (event) => {
          // A finger has events of its own.
          if (event.pointerType === 'touch') return;
          // The middle button starts a scroll of the browser's that sends no other input.
          if (event.button === 1) noteInput('any');
          if (event.button !== 0) return;
          press = { x: event.clientX, y: event.clientY };
          // The rows cover the list: only its scrollbar is the list itself.
          if (event.target !== list) return;
          mouseHolds = true;
          startHold();
        },
        options,
      );
      // The end of a press can be anywhere on the page, or not be told at all: some browsers send
      // none for a scrollbar. Any later sign that no button is down will do.
      const outside = { ...options, capture: true };
      window.addEventListener('pointerdown', endMouse, outside);
      window.addEventListener('pointerup', endMouse, outside);
      window.addEventListener('pointercancel', endMouse, outside);
      window.addEventListener('keydown', endMouse, outside);
      window.addEventListener(
        'wheel',
        (event) => {
          if (event.buttons === 0) endMouse();
        },
        outside,
      );
      window.addEventListener(
        'pointermove',
        (event) => {
          if (event.pointerType === 'touch') return;
          if (event.buttons === 0) {
            endMouse();
          } else if (
            press &&
            !mouseHolds &&
            Math.hypot(event.clientX - press.x, event.clientY - press.y) > SELECT_AFTER_PX
          ) {
            mouseHolds = true;
            startHold();
          }
        },
        outside,
      );

      // The list removes rows while messages come. An element that is gone still gets the events of
      // the finger on it, but the feed around it does not: they are listened to on the element.
      let touches = new AbortController();
      const endTouches = () => {
        touches.abort();
        if (touched.size === 0) return;
        noteLastScroll();
        touched.clear();
        release(list);
      };
      const holdTouch = (target: EventTarget) => {
        if (touches.signal.aborted) touches = new AbortController();
        if (!touched.has(target)) {
          touched.add(target);
          const onTarget = { passive: true, signal: touches.signal };
          target.addEventListener('touchmove', onTouchMove, onTarget);
          target.addEventListener('touchend', onTouchEnd, onTarget);
          target.addEventListener('touchcancel', onTouchEnd, onTarget);
        }
        startHold();
      };
      const heightOf = (event: TouchEvent) => (event.targetTouches[0] ?? event.touches[0])?.clientY;
      let lastMove: Event | null = null;
      const onTouchMove = (event: Event) => {
        // The element and the feed around it tell of the same move.
        if (event === lastMove) return;
        lastMove = event;
        const y = heightOf(event as TouchEvent);
        const moved = Number(y) - Number(touchY);
        touchY = y;
        // The hold can have been taken for over: the page lost the focus meanwhile.
        if (event.target) holdTouch(event.target);
        // A finger that moves slowly is still the reader's long after it touched the feed.
        if (moved < 0) noteInput('down');
        else if (moved > 0) noteInput('up');
      };
      const onTouchEnd = (event: Event) => {
        // Another finger can still be on the same element.
        if ((event as TouchEvent).targetTouches.length > 0 || !event.target) return;
        if (touched.size > 1) touched.delete(event.target);
        else endTouches();
      };
      list.addEventListener(
        'touchstart',
        (event) => {
          touchY = heightOf(event);
          if (event.target) holdTouch(event.target);
        },
        options,
      );
      list.addEventListener('touchmove', onTouchMove, options);
      // An end that got lost: the first finger of a new touch, or the last one leaves the screen.
      const noTouchBefore = (count: number) => (event: TouchEvent) => {
        if (event.touches.length === count && touched.size > 0) endTouches();
      };
      window.addEventListener('touchstart', noTouchBefore(1), outside);
      window.addEventListener('touchend', noTouchBefore(0), outside);
      window.addEventListener('touchcancel', noTouchBefore(0), outside);

      const endAll = () => {
        endMouse();
        endTouches();
      };
      window.addEventListener('blur', endAll, options);
      document.addEventListener(
        'visibilitychange',
        () => {
          if (document.visibilityState === 'hidden') endAll();
        },
        options,
      );
      return () => {
        listeners.abort();
        touches.abort();
        letGo();
        clearTimeout(lookTimer);
        catchUp = null;
      };
    },
  };
}
