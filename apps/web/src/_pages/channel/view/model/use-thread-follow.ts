import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  type MessageResponse,
  THREAD_REPLY_NEW_EVENT,
  ThreadReplyNewEvent,
  type ThreadReplyResponse,
} from '@app/contracts';
import { getSocket } from '@/shared/api';
import { contiguousThreadSeq, loadThreadToEnd } from './thread';
import { followsAfterScroll, isAtVeryEnd, isNearEnd, newReplyCount } from './thread-follow';

/**
 * How long after a press the panel may move again. The click of a tap comes a moment after its
 * `pointerup` and goes to whatever is under the finger then.
 */
const RELEASE_MS = 100;
/** The ends of a press. A context menu or another window can take the `pointerup` away. */
const RELEASE_EVENTS = ['pointerup', 'pointercancel', 'contextmenu', 'blur'] as const;

interface ThreadFollowOptions {
  channelId: string;
  rootId: string;
  /** Undefined until the thread is loaded. */
  root: MessageResponse | undefined;
  replies: readonly ThreadReplyResponse[];
  hasNextPage: boolean;
  /** How many rows the list shows, unconfirmed sends included, and the key of the last one. */
  rowCount: number;
  lastRowKey: string | undefined;
  currentUserId: string | undefined;
  /** The panel is being taken to a linked reply (UL-841): that scroll is the only one. */
  isSeekingReply: boolean;
  /** A reply is open in its editor in the list. */
  isEditing: boolean;
}

interface ThreadFollow {
  scrollerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  /** The button that calls `goToEnd`. */
  endButtonRef: RefObject<HTMLButtonElement | null>;
  /** Replies of other people below a reader who is not at the end; 0 while the panel follows. */
  newCount: number;
  endLoad: 'idle' | 'loading' | 'failed';
  /** The reader is pressing something in the list: nothing may come over it. */
  isPressed: boolean;
  /** To the end of the thread, reading what is not loaded; the focus goes to the last reply. */
  goToEnd: () => void;
  /** The reader has just sent a reply here: it is shown, wherever they were. */
  followOwnSend: () => void;
  /** The reader asked for the next page: they read on from where they are. */
  stayInPlace: () => void;
}

/**
 * The replies that came to the open thread by events. One past the loaded pages is not in the cache,
 * and the root's count does not say whose it is.
 */
function useHeardReplies(rootId: string): readonly ThreadReplyResponse[] {
  const [heard, setHeard] = useState<readonly ThreadReplyResponse[]>([]);
  useEffect(() => {
    const socket = getSocket();
    const onReply = (payload: unknown) => {
      // An invalid payload is reported where the cache takes it (`applyThreadReplyNewEvent`).
      const { data } = ThreadReplyNewEvent.safeParse(payload);
      if (data?.reply.parentId === rootId) setHeard((replies) => [...replies, data.reply]);
    };
    socket.on(THREAD_REPLY_NEW_EVENT, onReply);
    return () => {
      socket.off(THREAD_REPLY_NEW_EVENT, onReply);
    };
  }, [rootId]);
  return heard;
}

/**
 * Keeps the thread panel at its end for a reader who is there, and counts the new replies for one
 * who is not (UL-851). The rules are in `thread-follow.ts`. One panel shows one thread: the panel is
 * keyed by its root, so nothing here outlives a thread.
 */
export function useThreadFollow({
  channelId,
  rootId,
  root,
  replies,
  hasNextPage,
  rowCount,
  lastRowKey,
  currentUserId,
  isSeekingReply,
  isEditing,
}: ThreadFollowOptions): ThreadFollow {
  const queryClient = useQueryClient();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const endButtonRef = useRef<HTMLButtonElement>(null);
  const isLoaded = root !== undefined;
  const replyCount = root?.thread?.replyCount ?? 0;
  const heard = useHeardReplies(rootId);
  // Only what is in the list can be seen, whatever number the root says.
  const loadedCount = useMemo(() => contiguousThreadSeq(replies), [replies]);

  // The ref answers events between two renders, the state renders the button.
  const followingRef = useRef(false);
  const [isFollowing, setIsFollowing] = useState(false);
  const [seenCount, setSeenCount] = useState<number | null>(null);
  // What the thread had when it opened is not news.
  if (isLoaded && seenCount === null) setSeenCount(replyCount);
  const [endLoad, setEndLoad] = useState<ThreadFollow['endLoad']>('idle');

  /** The thread as last rendered, for the events. */
  const shownRef = useRef<{
    rowCount: number;
    lastRowKey: string | undefined;
    loadedCount: number;
    hasNextPage: boolean;
    isEditing: boolean;
  } | null>(null);
  const seekingRef = useRef(isSeekingReply);
  const topRef = useRef(0);
  /** What the reader is pressing, until it is clicked, and where it stood in the window. */
  const pressedRef = useRef<{ element: Element | null; top: number } | null>(null);
  const [isPressed, setIsPressed] = useState(false);
  /** A follow that waits for the end of a press. */
  const deferredRef = useRef(false);
  const focusLastRef = useRef(false);
  /** The button had the focus when it was pressed; it loses it while it is loading. */
  const refocusButtonRef = useRef(false);
  const mountedRef = useRef(false);
  const loadingRef = useRef(false);

  const setFollowing = useCallback((following: boolean) => {
    followingRef.current = following;
    if (!following) focusLastRef.current = false;
    setIsFollowing(following);
  }, []);

  /** Counts the replies as seen when the newest one is on screen. */
  const markSeen = useCallback(() => {
    const scroller = scrollerRef.current;
    const shown = shownRef.current;
    if (!scroller || !shown || !isNearEnd(scroller, shown.hasNextPage)) return;
    setSeenCount((seen) => Math.max(seen ?? 0, shown.loadedCount));
  }, []);

  /** Keeps what is pressed where it was: a reply lands above an unsent one and pushes it down. */
  const holdPressed = useCallback(() => {
    const scroller = scrollerRef.current;
    const pressed = pressedRef.current;
    if (!scroller || !pressed?.element?.isConnected) return;
    const moved = pressed.element.getBoundingClientRect().top - pressed.top;
    if (Math.abs(moved) < 1) return;
    scroller.scrollTop += moved;
    topRef.current = scroller.scrollTop;
  }, []);

  /** The editor is taller than its reply: only what of it is out of view moves the list. */
  const showEditor = useCallback(() => {
    const scroller = scrollerRef.current;
    const editor = contentRef.current?.querySelector('textarea')?.closest('[data-message-id]');
    if (!scroller || !editor) return;
    const view = scroller.getBoundingClientRect();
    const { top, bottom } = editor.getBoundingClientRect();
    if (top < view.top) scroller.scrollTop += top - view.top;
    else if (bottom > view.bottom)
      scroller.scrollTop += Math.min(bottom - view.bottom, top - view.top);
    topRef.current = scroller.scrollTop;
  }, []);

  const scrollToEnd = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || seekingRef.current) return;
    if (pressedRef.current) {
      deferredRef.current = true;
      return;
    }
    scroller.scrollTop = scroller.scrollHeight;
    topRef.current = scroller.scrollTop;
    markSeen();
  }, [markSeen]);

  /** To the end by itself, unless the reader is typing in the list: the field must stay put. */
  const follow = useCallback(() => {
    const active = document.activeElement;
    if (active?.matches('textarea, input') && contentRef.current?.contains(active)) {
      setFollowing(false);
    } else {
      scrollToEnd();
    }
  }, [scrollToEnd, setFollowing]);

  /** The list or its viewport changed size, or what is loaded did. */
  const settle = useCallback(
    (isAtEnd = isAtVeryEnd) => {
      const scroller = scrollerRef.current;
      const shown = shownRef.current;
      if (!scroller || !shown || seekingRef.current || followingRef.current) return;
      // Everything fits, or the reader's place has become the end: nothing has to move.
      const atEnd = isAtEnd(scroller, shown.hasNextPage);
      // An open editor stands still until the reader sends or asks for the end.
      setFollowing(atEnd && !shown.isEditing);
      if (atEnd) markSeen();
    },
    [markSeen, setFollowing],
  );

  /** Focuses the last reply, once the button that was pressed is about to go. */
  const focusLastReply = useCallback(() => {
    focusLastRef.current = false;
    const rows = contentRef.current?.querySelectorAll<HTMLElement>(
      '[data-message-id][tabindex="-1"]',
    );
    rows?.[rows.length - 1]?.focus({ preventScroll: true });
  }, []);

  const loadToEnd = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setEndLoad('loading');
    let result: ThreadFollow['endLoad'] = 'idle';
    try {
      await loadThreadToEnd(queryClient, channelId, rootId);
    } catch {
      result = 'failed';
    }
    loadingRef.current = false;
    if (!mountedRef.current) return;
    if (result === 'failed') focusLastRef.current = false;
    setEndLoad(result);
  }, [queryClient, channelId, rootId]);

  // Before the paint, so a reader at the end never sees the list without its newest reply.
  useLayoutEffect(() => {
    if (!isLoaded) return;
    const before = shownRef.current;
    const wasSeeking = seekingRef.current;
    shownRef.current = { rowCount, lastRowKey, loadedCount, hasNextPage, isEditing };
    seekingRef.current = isSeekingReply;
    // The rest came another way ("Load more", an own reply): its failed read is over.
    if (before?.hasNextPage && !hasNextPage) {
      setEndLoad((state) => (state === 'failed' ? 'idle' : state));
    }
    if (isSeekingReply) {
      followingRef.current = false;
      focusLastRef.current = false;
      return;
    }
    if (before?.rowCount !== rowCount) holdPressed();
    if (wasSeeking) topRef.current = scrollerRef.current?.scrollTop ?? 0;
    if (isEditing && before?.isEditing === false) {
      followingRef.current = false;
      showEditor();
    }
    if (!followingRef.current) {
      // A saved reply is a little taller than it was ("edited"): its reader is still at the end.
      settle(before?.isEditing && !isEditing ? isNearEnd : isAtVeryEnd);
      return;
    }
    if (before?.rowCount !== rowCount || before.lastRowKey !== lastRowKey) follow();
    else markSeen();
    // A thread longer than its page, read again, comes back without its newest replies.
    if (hasNextPage && before?.hasNextPage === false) void loadToEnd();
    if (focusLastRef.current && !hasNextPage) {
      // Only if the reader has not taken the focus elsewhere while the replies were read.
      const active = document.activeElement;
      if (active === null || active.contains(scrollerRef.current) || active.matches(':disabled')) {
        focusLastReply();
      } else {
        focusLastRef.current = false;
      }
    }
  }, [
    isLoaded,
    rowCount,
    lastRowKey,
    loadedCount,
    hasNextPage,
    isSeekingReply,
    isEditing,
    setFollowing,
    settle,
    follow,
    holdPressed,
    showEditor,
    markSeen,
    loadToEnd,
    focusLastReply,
  ]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return undefined;
    mountedRef.current = true;

    const onScroll = () => {
      const previousTop = topRef.current;
      topRef.current = scroller.scrollTop;
      const pressed = pressedRef.current;
      if (pressed?.element) pressed.top = pressed.element.getBoundingClientRect().top;
      const shown = shownRef.current;
      if (!shown || seekingRef.current) return;
      const wasFollowing = followingRef.current;
      const isAtEnd = followsAfterScroll({
        wasFollowing,
        previousTop,
        metrics: scroller,
        hasNextPage: shown.hasNextPage,
      });
      // Not by itself while a reply is being edited, as in `settle`.
      const follows = isAtEnd && (wasFollowing || !shown.isEditing);
      if (follows !== wasFollowing) setFollowing(follows);
      if (isAtEnd) markSeen();
    };

    // What the reader presses must stay under the pointer until the click has reached it.
    let release: ReturnType<typeof setTimeout> | undefined;
    const onPress = (event: PointerEvent) => {
      // A press on the scrollbar goes to the scroller itself and may end without an event.
      const { button, target } = event;
      if (button !== 0 || target === scroller || !(target instanceof Element)) return;
      clearTimeout(release);
      pressedRef.current = { element: target, top: target.getBoundingClientRect().top };
      setIsPressed(true);
    };
    // Now it may go: a page that this click asks for comes in above the button.
    const onClick = () => {
      if (pressedRef.current) pressedRef.current.element = null;
    };
    const onRelease = (event: Event) => {
      if (!pressedRef.current) return;
      // A mouse press moves the focus, and the `blur` of that element passes here too.
      if (event.type === 'blur' && event.target instanceof Node) return;
      clearTimeout(release);
      release = setTimeout(() => {
        pressedRef.current = null;
        setIsPressed(false);
        const deferred = deferredRef.current;
        deferredRef.current = false;
        if (deferred && followingRef.current) follow();
      }, RELEASE_MS);
    };

    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('pointerdown', onPress, { capture: true, passive: true });
    window.addEventListener('click', onClick, { capture: true });
    for (const type of RELEASE_EVENTS) window.addEventListener(type, onRelease, { capture: true });

    // A growing composer or the phone's keyboard takes height from the list, a late picture makes a
    // reply taller, and nothing scrolls then.
    const observer =
      typeof ResizeObserver === 'undefined' // jsdom
        ? undefined
        : new ResizeObserver(() => {
            if (followingRef.current) follow();
            else settle();
          });
    observer?.observe(scroller);
    observer?.observe(content);

    return () => {
      mountedRef.current = false;
      pressedRef.current = null;
      clearTimeout(release);
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('pointerdown', onPress, { capture: true });
      window.removeEventListener('click', onClick, { capture: true });
      for (const type of RELEASE_EVENTS) {
        window.removeEventListener(type, onRelease, { capture: true });
      }
      observer?.disconnect();
    };
  }, [follow, markSeen, setFollowing, settle]);

  const followOwnSend = useCallback(() => {
    if (seekingRef.current) return;
    setFollowing(true);
    scrollToEnd();
  }, [scrollToEnd, setFollowing]);

  // Before the focus is noticed missing: the button works again, and is where the reader left off.
  useLayoutEffect(() => {
    if (endLoad === 'loading') return;
    const button = endButtonRef.current;
    const active = document.activeElement;
    const isLost = active === null || active === document.body || active === button;
    if (endLoad === 'failed' && refocusButtonRef.current && isLost) {
      button?.focus({ preventScroll: true });
    }
    refocusButtonRef.current = false;
  }, [endLoad]);

  const goToEnd = useCallback(() => {
    followOwnSend();
    if (shownRef.current?.hasNextPage) {
      focusLastRef.current = true;
      refocusButtonRef.current = document.activeElement === endButtonRef.current;
      void loadToEnd();
    } else {
      focusLastReply();
    }
  }, [focusLastReply, followOwnSend, loadToEnd]);

  const stayInPlace = useCallback(() => {
    setFollowing(false);
  }, [setFollowing]);

  const isAway = isLoaded && !isSeekingReply && (!isFollowing || hasNextPage);
  const count = isAway
    ? newReplyCount(replyCount, seenCount ?? replyCount, [...replies, ...heard], currentUserId)
    : 0;
  // The button waits for the end of a press too: over what is pressed it would take the click.
  const [shownCount, setShownCount] = useState(count);
  if (!isPressed && shownCount !== count) setShownCount(count);
  return {
    scrollerRef,
    contentRef,
    endButtonRef,
    newCount: isPressed ? shownCount : count,
    endLoad,
    isPressed,
    goToEnd,
    followOwnSend,
    stayInPlace,
  };
}
