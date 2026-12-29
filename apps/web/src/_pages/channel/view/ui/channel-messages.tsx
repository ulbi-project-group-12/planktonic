import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArrowDown,
  Bookmark,
  BookmarkX,
  CornerUpRight,
  Landmark,
  Link2,
  ListTodo,
  MessageSquareReply,
  Pencil,
  Pin,
  PinOff,
  SmilePlus,
  Trash2,
} from 'lucide-react';
import { type FlatIndexLocationWithAlign, Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { useStore } from 'zustand';
import type { ChannelType, MessageResponse } from '@app/contracts';
import { MessageRow, type MessageRowAction } from '@/entities/message';
import { CreateTaskFromMessageDialog } from '@/features/create-task-from-message';
import { LinkMessageToTaskDialog } from '@/features/link-message-to-task';
import { SaveDecisionDialog } from '@/features/save-decision';
import { ForwardMessageDialog } from '@/features/forward-message';
import {
  forgetPinnedMessage,
  useLiveChannelPins,
  usePinActions,
  usePinnedMessageIds,
} from '@/features/pin-message';
import { ReactionPicker } from '@/features/react';
import { useSavedMessageIds, useToggleSavedMessage } from '@/features/save-message';
import { firstUnreadPosition, readFeedPosition, type ReadingPosition } from '../model/unread-above';
import { useMarkRead } from '../model/use-mark-read';
import { useWorkspace, useWorkspaceMembers } from '@/entities/workspace';
import { getApiErrorCode, getSessionStamp, useApiErrorText, useAuthMe } from '@/shared/api';
import { cn } from '@/shared/lib';
import {
  Button,
  MentionsProvider,
  Separator,
  Spinner,
  Typography,
  type MentionDirectory,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { getNewMessagesStore } from '../model/new-messages';
import { dividerRowKey, useNewMessagesDivider } from '../model/new-divider';
import { useCopyTypedText } from '../model/edit-notices';
import { useMessageEditing } from '../model/message-editing';
import {
  appendTaskToMessage,
  buildFeedRows,
  type FeedRow,
  keyOf,
  removeOutgoingMessage,
  returnToLatestMessages,
  type SendAnnouncement,
  useChannelMessages,
  useLiveChannelMessages,
  useSendMessage,
} from '../model/messages';
import {
  dropOutgoingHistory,
  nextOutgoingHistory,
  type OutgoingHistory,
} from '../model/outgoing-messages';
import {
  retryPendingChannelSend,
  useOutbox,
  useAnsweredSends,
  usePendingChannelSends,
} from '../model/composer-drafts';
import { useLiveChannelReactions, useToggleReaction } from '../model/reactions';
import { openThread, useLiveThreads } from '../model/thread';
import { MessageDeleteDialog } from './message-delete-dialog';
import { ChannelUnreadAbove } from './channel-unread-above';
import { MessageEditor } from './message-editor';
import { FeedRowFrame, UnreadWindowFeed, useJumpHighlight } from './unread-window-feed';
import { LinkedMessageNotice } from './linked-message-notice';
import { showStartOfTallRow } from './tall-row';
import { type JumpRequest, useFeedTarget } from '../model/feed-target';
import { useLinkedMessage } from '../model/linked-message';
import { withNewerCopies } from '../model/message-copies';
import { useChannelRefused } from '../model/channel-access';
import { useReaderScroll } from '../model/reader-scroll';
import { unreadWindowKey, useUnreadWindow, useUnreadWindowTarget } from '../model/unread-window';

interface ChannelMessagesProps {
  workspaceSlug: string;
  channelId: string;
  /** The channel's type: a closed channel never forwards to a public one (UL-200). */
  channelType?: ChannelType;
  /**
   * A message to show and highlight (`?message=`, UL-250): the feed opens on it, or goes to it when
   * it is already open (UL-859). One that is not in the loaded pages opens in a window around it,
   * like a search hit; one the api does not find leaves the feed as it is, with a notice (UL-861).
   */
  targetMessageId?: string;
  /**
   * The key of the project the channel belongs to, `null` for a DM or a group: the
   * create-task dialog prefills its project selector with it (UL-283), and the feed links
   * this project's task keys in message text (UL-290).
   */
  channelProjectKey?: string | null;
  /**
   * Changes each time this user submits a message from the composer: the feed then follows to the
   * newest end even if the user had scrolled up, so the sender lands on their optimistic row.
   */
  sendCount?: number;
  /**
   * Moves focus to the composer. Called after Retry or Hide/Delete of a failed row, whose buttons
   * disappear with the click, so keyboard focus is not dropped to the document body. Returns
   * whether it could (the composer may be disabled or not mounted); otherwise the feed takes focus.
   */
  onFocusComposer?: () => boolean;
  /** An archived channel is read-only: its messages offer no Edit or Delete. */
  isArchived?: boolean;
  /**
   * The api's `canManageChannel` for a `PUBLIC` or `PRIVATE` channel: whoever may manage it (channel,
   * project or workspace admin, ADR-0002 §5) may also delete other people's messages (UL-478).
   */
  canManageChannel?: boolean;
  /** A `DM` or `GROUP`: no channel admins, so a workspace OWNER/ADMIN taking part moderates it. */
  isConversation?: boolean;
  /**
   * A message to open the channel on (`?aroundSeq=`, a search hit, UL-366): the feed opens in a
   * window around it, centred and briefly highlighted, instead of at the first unread or newest.
   */
  jumpToSeq?: string | null;
  /**
   * A pin chosen in the "Pinned" panel (UL-248): the feed goes to that message as it does for a
   * link, wherever it is (UL-865), highlights it for a moment and gives it the focus.
   */
  jumpRequest?: JumpRequest | null;
}

/** How close to the end (px) still counts as "reading the newest messages". */
const AT_BOTTOM_SLACK_PX = 48;
const LOAD_OLDER_THRESHOLD_PX = 120;
// Virtuoso requires positive indices. Leave room to prepend the channel's history.
const INITIAL_ITEM_INDEX = 1_000_000_000;
/** How long after the feed was sent to its end, or its rows grew, the list may correct its offset. */
const SETTLE_MS = 300;
/** A list opens in frames, not in time: on a busy machine that many can take longer than the above. */
const OPENING_FRAMES = 20;
/** How long after the reader's input a scroll is still theirs: a smooth one takes many frames. */
const READER_SCROLL_MS = 1_000;
/** Frames over which a prepend keeps the reading position while rows are measured. */
const RESTORE_FRAMES = 6;
/** Input that starts a scroll of the user's own: it ends the restoring of the reading position. */
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
const SCROLL_DOWN_KEYS = new Set(['ArrowDown', 'End', 'PageDown']);
const SCROLL_UP_KEYS = new Set(['ArrowUp', 'Home', 'PageUp']);

function scrollToEnd(list: HTMLElement): void {
  list.scrollBy({ top: list.scrollHeight - list.clientHeight - list.scrollTop });
}

function measureFeed(list: HTMLElement) {
  return { list, content: list.scrollHeight, viewport: list.clientHeight };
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

/** Whether the reader is typing somewhere: the focus stays there. */
function isTyping(): boolean {
  return (
    document.activeElement?.closest('input, textarea, select, [contenteditable="true"]') != null
  );
}

/** Whether the end of message `seq` is on screen, or as near as counts as the end of the feed. */
function showsEndOf(list: HTMLElement, seq: string): boolean {
  const row = list.querySelector(`[data-message-seq="${seq}"]`);
  if (!row) return false;
  const below = row.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom;
  return below <= AT_BOTTOM_SLACK_PX;
}

function isAtBottom(list: HTMLElement): boolean {
  return list.scrollHeight - list.scrollTop - list.clientHeight <= AT_BOTTOM_SLACK_PX;
}

function failureText(
  t: ReturnType<typeof useTranslations<'chat.feed'>>,
  errorText: ReturnType<typeof useApiErrorText>,
  failure: Extract<FeedRow, { status: 'failed' }>['failure'],
): string {
  // The HTTP status stays out of the text: it means nothing to the reader.
  return failure.code
    ? errorText({ code: failure.code, params: failure.params, message: failure.message })
    : t(`failure.${failure.reason}`);
}

/** DOM id of a failed row's status caption, referenced by its buttons. */
function failureCaptionId(row: Extract<FeedRow, { status: 'failed' }>): string {
  return `outgoing-failure-${keyOf(row.clientMsgId)}`;
}

function announcementText(
  t: ReturnType<typeof useTranslations<'chat.feed'>>,
  errorText: ReturnType<typeof useApiErrorText>,
  announcement: SendAnnouncement,
): string {
  if (announcement.kind !== 'failed') return t(`announce.${announcement.kind}`);
  const reason = failureText(t, errorText, announcement.failure);
  return announcement.failure.retryable
    ? t('announce.failedRetryable', { reason })
    : t('announce.failedFinal', { reason });
}

const EMPTY_MESSAGES: readonly never[] = [];

/** The virtualized feed of the open channel, oldest first, with outgoing rows at the end. */
export function ChannelMessages({
  workspaceSlug,
  channelId,
  targetMessageId,
  channelProjectKey = null,
  channelType = 'PUBLIC',
  sendCount = 0,
  onFocusComposer,
  isArchived = false,
  canManageChannel = false,
  isConversation = false,
  jumpToSeq = null,
  jumpRequest = null,
}: ChannelMessagesProps) {
  const t = useTranslations('chat.feed');
  const tPullRequest = useTranslations('chat.pullRequest');
  const tCommon = useTranslations('common.actions');
  const tTask = useTranslations('task');
  const tDecision = useTranslations('project.decisions');
  const tPins = useTranslations('chat.pins');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const me = useAuthMe();
  const currentUserId = me.data?.id;
  const messages = useChannelMessages(channelId, currentUserId);
  useLiveChannelMessages(channelId, currentUserId);
  useLiveChannelReactions(channelId, currentUserId);
  useLiveThreads(channelId);
  // A channel whose unread messages do not fit on the live page opens on the first of them, in a
  // window of its own (UL-233); the live feed keeps loading and listening underneath.
  const unreadTarget = useUnreadWindowTarget(
    workspaceSlug,
    channelId,
    { projectKey: channelProjectKey, isConversation },
    {
      messages: messages.data?.messages,
      settled: messages.data !== undefined || messages.isError,
      // `isError` alone forgets the failure when an edit is written into the cache.
      failed:
        messages.isError || (messages.fetchStatus === 'idle' && messages.failureReason !== null),
      refreshing: messages.fetchStatus !== 'idle' && !messages.isFetchingNextPage,
      viewingHistory: messages.data?.isViewingHistory === true,
    },
    currentUserId,
    jumpToSeq,
  );
  /** A pin or the message of a `?message=` link, whichever was asked for last. */
  const target = useFeedTarget({
    channelId,
    linkedId: targetMessageId ?? null,
    hitSeq: jumpToSeq,
    request: jumpRequest,
  });
  const targetKey = target?.key ?? null;
  const targetId = target?.messageId;
  /** That message once the feed has found it and shows it, `null` before that. */
  const [shownTarget, setShownTarget] = useState<{
    key: string;
    seq: string;
    /** The live list goes to it, or opens on it; or the open window has it (UL-865). */
    place: 'list' | 'newList' | 'window';
    /**
     * Whether the channel is still finding out where its unread messages start. A row known from
     * an earlier visit can go meanwhile, with the refresh of the feed.
     */
    unconfirmed: boolean;
  } | null>(null);
  const isTargetShown = shownTarget !== null && shownTarget.key === targetKey;
  // One decision for the live feed, the window and the link: whichever is refused, all of them are.
  const accessDenied = useChannelRefused(channelId);
  // The reader can be in a window, a search hit's for one, over a live feed that has not loaded.
  const hasWindow =
    unreadTarget.aroundSeq !== null &&
    queryClient.getQueryData(unreadWindowKey(channelId, unreadTarget.aroundSeq)) !== undefined;
  const link = useLinkedMessage({
    channelId,
    target,
    shown: isTargetShown,
    feedLoaded: messages.data !== undefined || hasWindow,
    feedReady:
      messages.data === undefined
        ? hasWindow && messages.fetchStatus !== 'fetching'
        : (!messages.isFetching || messages.isFetchingNextPage) &&
          !messages.data.messages.some((message) => message.id === targetId),
    refused: accessDenied,
  });
  // Until the api has said where the link leads, a channel that is only being opened shows neither
  // its newest messages nor its unread window: they would flash by. One already open stays, a window
  // that has just loaded too, and so does one that was refused: Retry reads it again.
  const feedShownRef = useRef<string | null>(null);
  const holdsFeed =
    link.resolving && !hasWindow && feedShownRef.current !== channelId && !accessDenied;
  const windowSeq = holdsFeed ? null : unreadTarget.aroundSeq;
  const unreadWindow = useUnreadWindow(channelId, windowSeq);
  const inUnreadWindow = windowSeq !== null;
  // While a window loads, or after that failed, the live rows already on screen stay there (UL-830).
  // A channel that opens straight into a window never showed them: it has the window's own spinner
  // and error, and does not flash the newest messages first.
  const liveShownRef = useRef<string | null>(null);
  const showWindow =
    inUnreadWindow && (unreadWindow.data !== undefined || liveShownRef.current !== channelId);
  // A window opened by a jump (UL-366, UL-861) rather than at the first unread message.
  const isPin = target?.isPin === true;
  const jumpSeq = isPin ? (isTargetShown ? shownTarget.seq : link.seq) : (jumpToSeq ?? link.seq);
  const inJumpWindow = jumpSeq !== null && windowSeq === jumpSeq;
  /** The pin that the list of the open window was mounted for; it stays there without the pin. */
  const windowId = `${String(windowSeq)}:${String(unreadTarget.revision)}`;
  const [windowPin, setWindowPin] = useState<{
    windowId: string;
    key: string;
    seq: string;
  } | null>(null);
  const goToInWindow = windowPin?.windowId === windowId ? windowPin : null;
  // The highlight lives here, not in the window: a hit among the newest messages hands over to the
  // live feed at once, and the row must stay highlighted there. Its time starts once a page with
  // the row has loaded, in whichever feed shows it.
  const highlightSeq = useJumpHighlight(
    jumpSeq,
    inUnreadWindow ? unreadWindow.data !== undefined : messages.data !== undefined,
    isPin ? targetKey : null,
  );
  const windowMessages = unreadWindow.data?.messages;
  const { leave: leaveUnreadWindow } = unreadTarget;
  // The window's own scroller: its rows are read by the same rule as the live feed's (UL-231).
  const [windowScroller, setWindowScroller] = useState<HTMLElement | null>(null);
  const setWindowScrollerElement = useCallback((element: HTMLElement | Window | null) => {
    setWindowScroller(element instanceof HTMLElement ? element : null);
  }, []);
  // Where the live feed opens after the window: at the window's last message when the window reached
  // its end, so messages that arrived meanwhile wait below instead of being skipped over, or with
  // the first unread message at the top. With `center` it is the message of a link or a pin.
  const [liveAnchor, setLiveAnchor] = useState<{
    channelId: string;
    seq: string;
    align: 'start' | 'center' | 'end';
  } | null>(null);
  // The live feed was reset to its latest page: that one opens at its end, not on the link again.
  if (messages.isPending && liveAnchor?.align === 'center') setLiveAnchor(null);
  // Whether the reader was at the newest end before the latest change. Updated on scroll, so it
  // describes the position the user chose, not the one a new message pushed the content to. Every
  // jump away from the end says so here: its scroll would look like the list settling.
  const atBottomRef = useRef(true);
  const newestLiveSeq = messages.data?.messages.at(-1)?.seq;
  const { giveUp: giveUpLink } = link;
  // The bar's Go button disappears with the click, and the panel of pins closes: the row they lead
  // to takes the focus as soon as a feed has rendered it.
  const [focusUnreadRequest, setFocusUnreadRequest] = useState<{
    channelId: string;
    seq: string;
  } | null>(null);
  // Until then the reader can have gone on to another place, and the old row must not take it.
  const askedPlace = `${channelId}:${targetKey ?? ''}:${jumpToSeq ?? ''}`;
  const [focusPlace, setFocusPlace] = useState(askedPlace);
  if (focusPlace !== askedPlace) {
    setFocusPlace(askedPlace);
    setFocusUnreadRequest(null);
  }
  const leaveWindowAt = useCallback(
    (newestSeq?: string) => {
      if (newestSeq === undefined) {
        giveUpLink();
        setFocusUnreadRequest(null);
      }
      if (newestSeq !== undefined && newestLiveSeq !== undefined) {
        atBottomRef.current = BigInt(newestLiveSeq) <= BigInt(newestSeq);
      }
      setLiveAnchor(newestSeq === undefined ? null : { channelId, seq: newestSeq, align: 'end' });
      leaveUnreadWindow();
    },
    [channelId, giveUpLink, leaveUnreadWindow, newestLiveSeq],
  );
  const send = useSendMessage();
  const copyTyped = useCopyTypedText();
  const tEditor = useTranslations('chat.editor');
  const pendingSends = usePendingChannelSends(channelId);
  const answeredSends = useAnsweredSends();
  const members = useWorkspaceMembers(workspaceSlug);
  // Pins are shared by the channel (UL-248): anyone who can read an active channel pins and unpins.
  const pinnedIds = usePinnedMessageIds(channelId);
  // Other readers' pins and unpins arrive over the socket (UL-249).
  useLiveChannelPins(channelId);
  const pinActions = usePinActions(channelId);
  // TanStack's `mutate` keeps its identity, so the memoized menu below stays stable.
  const pinMessage = pinActions.pin.mutate;
  const unpinMessage = pinActions.unpin.mutate;
  // Who may delete other people's messages (UL-478, ADR-0002 §7): the channel's managers, or in a
  // DM or group a workspace OWNER/ADMIN. The server decides; this only offers the action.
  const workspaceRole = useWorkspace(workspaceSlug).data?.role;
  const canModerate = isConversation
    ? workspaceRole === 'OWNER' || workspaceRole === 'ADMIN'
    : canManageChannel;
  // Mentions in the feed (UL-253) show the name a user has now; the body keeps only the id.
  const mentionDirectory = useMemo<MentionDirectory>(() => {
    const names = new Map(
      (members.data ?? []).map((member) => [member.userId.toLowerCase(), member.name]),
    );
    return { currentUserId, nameOf: (userId) => names.get(userId.toLowerCase()) };
  }, [members.data, currentUserId]);
  // The inline edit is kept beside the drafts, not in the editor: the virtual list unmounts rows
  // scrolled out of view, the feed may pass through its error state, and another channel is another
  // page. None of that may lose the text or the outcome of a save.
  const editing = useMessageEditing(channelId, mentionDirectory.nameOf);
  const editingId = editing.draft?.messageId;
  const { closeDeleted: closeEditor } = editing;
  const [deletingMessage, setDeletingMessage] = useState<MessageResponse | null>(null);
  // The message the create-task dialog is open for (UL-283); null while it is closed.
  const [taskSource, setTaskSource] = useState<MessageResponse | null>(null);
  // The message the «link to task» dialog is open for (UL-287); null while it is closed.
  const [linkSource, setLinkSource] = useState<string | null>(null);
  // The message the reaction picker is open for (UL-246); null while it is closed.
  const [reactingTo, setReactingTo] = useState<string | null>(null);
  const tReactions = useTranslations('chat.reactions');
  const toggleReaction = useToggleReaction(channelId, {
    onError: (error) => {
      // A coded refusal (403 `message.react_forbidden`, …) says why; anything else is "try again".
      toast({
        palette: 'danger',
        title: getApiErrorCode(error) ? errorText(error) : tReactions('failed'),
      });
    },
  });
  // Stable for the memoized rows: `mutate` is read through a ref at click time.
  const toggleReactionRef = useRef(toggleReaction.mutate);
  toggleReactionRef.current = toggleReaction.mutate;
  const handleToggleReaction = useCallback((messageId: string, emoji: string, on: boolean) => {
    toggleReactionRef.current({ messageId, emoji, on });
  }, []);
  // The message the save-decision window is open for (UL-377); null while it is closed.
  const [decisionSource, setDecisionSource] = useState<MessageResponse | null>(null);
  // The message the forward dialog is open for (UL-200); null while it is closed.
  const [forwardSource, setForwardSource] = useState<MessageResponse | null>(null);
  // The page is remounted on a channel switch. Should this feed ever get another `channelId` all the
  // same, a delete or a task draft chosen in the previous channel must not stay open here (the DELETE
  // or the POST would go with the other channel's message id).
  const [deletingIn, setDeletingIn] = useState(channelId);
  if (deletingIn !== channelId) {
    setDeletingIn(channelId);
    setDeletingMessage(null);
    setTaskSource(null);
    setLinkSource(null);
    setReactingTo(null);
    setDecisionSource(null);
    setForwardSource(null);
  }
  const listRef = useRef<VirtuosoHandle>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const readingPositionRef = useRef<ReadingPosition | undefined>(undefined);
  // The scroller as state too: the read marks watch its rows once Virtuoso has mounted it (UL-231).
  const [scrollerElement, setScrollerElement] = useState<HTMLElement | null>(null);
  /** The offset the reader was last seen at, or the list last moved to. */
  const knownTopRef = useRef(0);
  /** The size of the feed at that moment. */
  const knownSizeRef = useRef<ReturnType<typeof measureFeed> | null>(null);
  /** Where the feed ended before its size last changed: a cut offset lands exactly there. */
  const previousEndRef = useRef(-1);
  const noteSize = useCallback((list: HTMLElement) => {
    const size = knownSizeRef.current;
    const next = measureFeed(list);
    if (size?.list === list && size.content - size.viewport !== next.content - next.viewport) {
      previousEndRef.current = size.content - size.viewport;
    }
    knownSizeRef.current = next;
  }, []);
  /** When the feed was last sent to its end. */
  const followedAtRef = useRef(Number.NEGATIVE_INFINITY);
  /** When the list was mounted: until its own first scroll it cannot be sent anywhere. */
  const listMountedAtRef = useRef(Number.NEGATIVE_INFINITY);
  /** Whether that scroll, to the place the list was mounted for, can still be to come. */
  const listOpeningRef = useRef(false);
  /** When the reader last touched the feed. */
  const readerInputAtRef = useRef(Number.NEGATIVE_INFINITY);
  /**
   * When input of the reader's last asked to scroll up. Its scroll can still be to come, or on its
   * way; one without any input (a find in the page, a screen reader) is told by its scroll event.
   */
  const readerLeavingAtRef = useRef(Number.NEGATIVE_INFINITY);
  /**
   * The last scroll the feed asked the list for: the list may repeat it, unless a scroll up of the
   * reader's has overtaken it. The scroll a list opens with is not one of these and always goes
   * through, also when the wheel still turns from the channel before.
   */
  const askedScrollRef = useRef<'none' | 'repeats' | 'overtaken'>('none');
  const scrollListTo = useCallback((location: FlatIndexLocationWithAlign) => {
    askedScrollRef.current = 'repeats';
    listRef.current?.scrollToIndex(location);
  }, []);
  /** Whether the list opens at its newest message, not at the place the unread window ended. */
  const opensAtEndRef = useRef(true);
  /** Whether it opens on the message of a link or a pin: the reader is not at the end then. */
  const opensOnTargetRef = useRef(false);
  /**
   * The list is still opening on that message: by estimated heights it can stand at its end for a
   * moment, and following the end from there would lose the message.
   */
  const openingOnTargetRef = useRef(false);
  const overtakeListScroll = () => {
    if (askedScrollRef.current === 'repeats') askedScrollRef.current = 'overtaken';
  };
  const setScroller = useCallback(
    (element: HTMLElement | Window | null) => {
      const list = element instanceof HTMLElement ? element : null;
      scrollerRef.current = list;
      if (list) {
        const noteTop = () => {
          knownTopRef.current = list.scrollTop;
          noteSize(list);
        };
        noteTop();
        openingOnTargetRef.current = opensOnTargetRef.current;
        if (openingOnTargetRef.current) atBottomRef.current = false;
        listMountedAtRef.current = performance.now();
        listOpeningRef.current = true;
        askedScrollRef.current = 'none';
        // What happened in the list before (another channel's) does not explain this one's scrolls.
        followedAtRef.current = Number.NEGATIVE_INFINITY;
        readerInputAtRef.current = Number.NEGATIVE_INFINITY;
        readerLeavingAtRef.current = Number.NEGATIVE_INFINITY;
        watchListScrolls(
          list,
          () => askedScrollRef.current !== 'overtaken',
          (method) => {
            noteTop();
            // The list opens by estimated heights: its rows can grow, and the unread bar can come,
            // before the scroll event tells of it. The reader has not left the end then.
            const opening = method === 'scrollTo' && askedScrollRef.current === 'none';
            if (opening && opensAtEndRef.current) {
              followedAtRef.current = performance.now();
            }
          },
        );
      }
      setScrollerElement(scrollerRef.current);
    },
    [noteSize],
  );
  /** The channel whose older page is still to come, and its oldest message when it was asked for. */
  const deferredOlderRef = useRef<{ channelId: string; oldestSeq?: string } | undefined>(undefined);
  const { fetchNextPage, hasNextPage, isFetching, isFetchingNextPage, isFetchNextPageError } =
    messages;
  const hasFeedError = messages.isLoadingError || accessDenied;
  // A first load that failed or was paused offline stays "failed" for this channel until data
  // arrives: a retry (or the resume when the network is back) keeps the failed screen with a busy
  // Retry instead of swapping in the loading screen, which would unmount the focused button.
  const [stalledIn, setStalledIn] = useState<string | null>(null);
  const firstLoadStalled = !messages.data && (messages.isLoadingError || messages.isPaused);
  if (firstLoadStalled && stalledIn !== channelId) setStalledIn(channelId);
  if (messages.data && stalledIn !== null) setStalledIn(null);
  const firstLoadFailed = !messages.data && (firstLoadStalled || stalledIn === channelId);
  // The same for a window that failed over live rows: its Retry stays, busy, while it loads again.
  const windowMissing = inUnreadWindow && !showWindow;
  const windowKey = windowMissing ? `${channelId}:${windowSeq}` : null;
  const [failedWindow, setFailedWindow] = useState<string | null>(null);
  if (windowMissing && unreadWindow.isError && failedWindow !== windowKey) {
    setFailedWindow(windowKey);
  }
  if (!windowMissing && failedWindow !== null) setFailedWindow(null);
  const windowFailed = windowMissing && failedWindow === windowKey;
  const viewingHistory = messages.data?.isViewingHistory ?? false;
  const confirmed = messages.data?.messages ?? EMPTY_MESSAGES;
  // Unsent messages a closed page left behind come back with Retry (UL-194).
  useOutbox(channelId, currentUserId, confirmed);
  useEffect(() => {
    const showsLive = !showWindow && !holdsFeed && !accessDenied && confirmed.length > 0;
    liveShownRef.current = showsLive ? channelId : null;
    if (showsLive || (showWindow && unreadWindow.data !== undefined)) {
      feedShownRef.current = channelId;
    } else if (feedShownRef.current !== channelId) {
      feedShownRef.current = null;
    }
  });
  // Confirmed messages merged with this client's outgoing rows; the newest end of the list.
  const rows = useMemo(
    () => buildFeedRows(confirmed, pendingSends, currentUserId),
    [confirmed, pendingSends, currentUserId],
  );
  // Live rows and window rows are two views of one contiguous history. Their union is enough to
  // tell the unread rows above the viewport from those below it when no page between is missing.
  const loadedUnreadRows = useMemo(
    () => (windowMessages ? [...confirmed, ...windowMessages] : confirmed),
    [confirmed, windowMessages],
  );
  const loadedOwnSeqs = useMemo(() => {
    if (currentUserId === undefined) return [];
    const me = currentUserId.toLowerCase();
    return [
      ...new Set(
        loadedUnreadRows
          .filter((message) => message.authorId.toLowerCase() === me)
          .map((message) => message.seq),
      ),
    ];
  }, [currentUserId, loadedUnreadRows]);
  // Messages count as read once on screen in a visible, focused tab (UL-231), in the live feed or
  // in the unread window, whichever is shown. Nothing is read before the window decision is made
  // (UL-233): a mark sent first would move the pointer the decision is made from.
  // Live rows shown in place of a window that has not loaded are not read either: a mark there
  // would skip the unread messages the window is for. The same while a link is being looked up: the
  // reader asked for another place, not for the messages on screen until then (UL-861). That holds
  // through the attempts after a failure and the wait for a connection too.
  const activeReadScroller =
    unreadTarget.pending || link.resolving || link.retrying || link.offline
      ? null
      : inUnreadWindow
        ? showWindow
          ? windowScroller
          : null
        : scrollerElement;
  const readThrough = useMarkRead(
    channelId,
    activeReadScroller,
    unreadTarget.unread?.lastReadSeq,
    loadedOwnSeqs,
  );
  // «New» stands above the first message that was unread when the channel was opened (UL-232).
  const firstUnreadSeq = useNewMessagesDivider(channelId);
  const dividerKey = dividerRowKey(rows, firstUnreadSeq, hasNextPage, currentUserId);
  // Moving the first index back by the number of prepended rows keeps the reading position.
  const firstItemIndex = INITIAL_ITEM_INDEX + (messages.data?.offset ?? 0);

  // One stable actions array for every confirmed row: the memoized MessageRow skips re-renders
  // only while its props keep their identity, and `onSelect` receives the row's own message id
  // from the row context, resolved to the full cached message (with its version) at click time,
  // so nothing goes stale. The refs always point at the latest render's values.
  const startEditRef = useRef(editing.start);
  startEditRef.current = editing.start;
  const confirmedRef = useRef<readonly MessageResponse[]>(confirmed);
  confirmedRef.current = showWindow ? (windowMessages ?? EMPTY_MESSAGES) : confirmed;
  // Personal saves (UL-250): the menu offers save or remove, the row shows a mark.
  const savedIds = useSavedMessageIds(channelId);
  // Read through a ref by the menu, so a save does not rebuild the shared actions array and
  // re-render every row; the toggled row re-renders anyway, its mark (timeAccessories) changed.
  const savedIdsRef = useRef(savedIds);
  savedIdsRef.current = savedIds;
  const toggleSaved = useToggleSavedMessage();
  const toggleSavedRef = useRef(toggleSaved.mutate);
  toggleSavedRef.current = toggleSaved.mutate;
  const messageActions = useMemo<MessageRowAction[]>(
    () => [
      {
        // The thread panel (UL-243); a deleted root opens from its thread line (UL-244).
        id: 'reply-in-thread',
        label: t('replyInThreadAction'),
        icon: <MessageSquareReply className="size-3.5 text-fg-muted" />,
        // An archive takes no replies; a thread already there still opens from its thread line.
        visible: () => !isArchived,
        onSelect: ({ message }) => {
          openThread(channelId, message.id);
        },
      },
      {
        id: 'edit',
        label: t('editAction'),
        icon: <Pencil className="size-3.5 text-fg-muted" />,
        visible: ({ isOwnMessage, message }) =>
          isOwnMessage &&
          message.pullRequest === undefined &&
          message.deletedAt == null &&
          !isArchived,
        // One draft at a time: another message's unsaved text is never replaced.
        disabled: editingId !== undefined,
        onSelect: ({ message }) => {
          const full = confirmedRef.current.find((item) => item.id === message.id);
          if (!full) return;
          // The answer to a link would put a window over the editor.
          giveUpLink();
          startEditRef.current(full);
        },
      },
      {
        id: 'react',
        label: t('reactAction'),
        icon: <SmilePlus className="size-3.5 text-fg-muted" />,
        visible: ({ message }) => message.deletedAt == null && !isArchived,
        onSelect: ({ message }) => {
          setReactingTo(message.id);
        },
      },
      {
        id: 'save',
        label: t('saveAction'),
        icon: <Bookmark className="size-3.5 text-fg-muted" />,
        // An archived channel is read-only: its menu stays closed, Saved still removes.
        visible: ({ message }) =>
          !isArchived && message.deletedAt == null && !savedIdsRef.current.has(message.id),
        onSelect: ({ message }) => {
          toggleSavedRef.current(
            { channelId, messageId: message.id, saved: true },
            { onError: () => toast({ palette: 'danger', title: t('saveToggleFailed') }) },
          );
        },
      },
      {
        id: 'unsave',
        label: t('unsaveAction'),
        icon: <BookmarkX className="size-3.5 text-fg-muted" />,
        visible: ({ message }) =>
          !isArchived && message.deletedAt == null && savedIdsRef.current.has(message.id),
        onSelect: ({ message }) => {
          toggleSavedRef.current(
            { channelId, messageId: message.id, saved: false },
            { onError: () => toast({ palette: 'danger', title: t('saveToggleFailed') }) },
          );
        },
      },
      {
        id: 'forward',
        label: t('forwardAction'),
        icon: <CornerUpRight className="size-3.5 text-fg-muted" />,
        visible: ({ message }) => message.deletedAt == null,
        onSelect: ({ message }) => {
          const full = confirmedRef.current.find((item) => item.id === message.id);
          if (full) setForwardSource(full);
        },
      },
      {
        id: 'create-task',
        label: tTask('fromMessage.action'),
        icon: <ListTodo className="size-3.5 text-fg-muted" />,
        visible: ({ message }) => message.deletedAt == null && !isArchived,
        onSelect: ({ message }) => {
          const full = confirmedRef.current.find((item) => item.id === message.id);
          if (full) setTaskSource(full);
        },
      },
      {
        id: 'link-task',
        label: tTask('linkMessage.action'),
        icon: <Link2 className="size-3.5 text-fg-muted" />,
        visible: ({ message }) => message.deletedAt == null && !isArchived,
        onSelect: ({ message }) => {
          setLinkSource(message.id);
        },
      },
      {
        id: 'save-decision',
        label: tDecision('save.action'),
        icon: <Landmark className="size-3.5 text-fg-muted" />,
        // A decision belongs to the project of the discussion: a DM or a group has none.
        visible: ({ message }) =>
          channelProjectKey != null && message.deletedAt == null && !isArchived,
        onSelect: ({ message }) => {
          const full = confirmedRef.current.find((item) => item.id === message.id);
          if (full) setDecisionSource(full);
        },
      },
      {
        id: 'pin',
        label: tPins('pinAction'),
        icon: <Pin className="size-3.5 text-fg-muted" />,
        visible: ({ message }) =>
          !pinnedIds.has(message.id) && message.deletedAt == null && !isArchived,
        onSelect: ({ message }) => {
          pinMessage(
            { channelId, messageId: message.id },
            {
              onError: (error) => {
                toast({
                  palette: 'danger',
                  title: tPins('pinFailed'),
                  description: errorText(error),
                });
              },
            },
          );
        },
      },
      {
        id: 'unpin',
        label: tPins('unpinAction'),
        icon: <PinOff className="size-3.5 text-fg-muted" />,
        visible: ({ message }) =>
          pinnedIds.has(message.id) && message.deletedAt == null && !isArchived,
        onSelect: ({ message }) => {
          unpinMessage(
            { channelId, messageId: message.id },
            {
              onError: (error) => {
                toast({
                  palette: 'danger',
                  title: tPins('unpinFailed'),
                  description: errorText(error),
                });
              },
            },
          );
        },
      },
      {
        id: 'delete',
        label: t('deleteAction'),
        icon: <Trash2 className="size-3.5" />,
        danger: true,
        visible: ({ isOwnMessage, message }) =>
          (isOwnMessage || canModerate) && message.deletedAt == null && !isArchived,
        onSelect: ({ message }) => {
          const full = confirmedRef.current.find((item) => item.id === message.id);
          if (full) setDeletingMessage(full);
        },
      },
    ],
    [
      t,
      tTask,
      tPins,
      tDecision,
      editingId,
      isArchived,
      canModerate,
      channelProjectKey,
      pinnedIds,
      channelId,
      giveUpLink,
      pinMessage,
      unpinMessage,
      errorText,
    ],
  );
  // Stable for the memoized rows: the thread line opens the panel of its own message (UL-244).
  const openThreadOf = useCallback(
    (messageId: string) => {
      openThread(channelId, messageId);
    },
    [channelId],
  );
  // Stable accessories per combination of "edited", pinned (UL-248) and saved (UL-250), so the
  // memoized rows keep skipping re-renders.
  const accessories = useMemo(() => {
    const edited = (
      <Typography key="edited" as="span" size="caption" color="text-muted">
        {t('edited')}
      </Typography>
    );
    const pinned = (
      <Typography
        key="pinned"
        as="span"
        size="caption"
        color="text-muted"
        className="inline-flex items-center gap-1"
      >
        <Pin className="size-3" aria-hidden />
        {tPins('pinned')}
      </Typography>
    );
    const saved = (
      <span key="saved" className="inline-flex items-center gap-1 text-caption text-brand-text">
        <Bookmark className="size-3 fill-current" aria-hidden />
        {t('saved')}
      </span>
    );
    // Indexed by edited (4) + pinned (2) + saved (1).
    return [0, 1, 2, 3, 4, 5, 6, 7].map((index): ReactNode => {
      const parts = [edited, pinned, saved].filter(
        (_, bit) => Math.floor(index / 2 ** (2 - bit)) % 2 === 1,
      );
      if (parts.length === 0) return null;
      return parts.length === 1 ? parts[0] : parts;
    });
  }, [t, tPins]);

  // Screen-reader announcements derived from outgoing changes, so a late failure after delivery
  // is never announced and a confirmed failed row is announced as sent. The tracked history is
  // scoped to the current channel and survives a transient disappearance from the backup store
  // until the canonical message is confirmed or the row is explicitly dropped by the user.
  const outgoingHistoryRef = useRef<OutgoingHistory>({ prev: [], missing: new Set() });
  const announcementChannelRef = useRef(channelId);
  const [announcement, setAnnouncement] = useState<{
    value: SendAnnouncement | null;
    id: number;
    channelId: string;
  }>({ value: null, id: 0, channelId });
  useEffect(() => {
    // Switching channels starts a fresh outgoing history and clears stale announcements:
    // A → B → A must not replay the old channel's status. Seed the history with the current
    // pending rows so existing failed/pending rows do not look like new events.
    if (announcementChannelRef.current !== channelId) {
      announcementChannelRef.current = channelId;
      outgoingHistoryRef.current = { prev: pendingSends, missing: new Set() };
      setAnnouncement({ value: null, id: 0, channelId });
    }
    const { next, announcement: nextAnnouncement } = nextOutgoingHistory(
      outgoingHistoryRef.current,
      pendingSends,
      confirmed,
      answeredSends,
    );
    if (nextAnnouncement) {
      setAnnouncement((current) => ({ value: nextAnnouncement, id: current.id + 1, channelId }));
    }
    outgoingHistoryRef.current = next;
  }, [pendingSends, confirmed, answeredSends, channelId]);

  const loadOlder = useCallback(() => {
    if (!hasNextPage || isFetching) return;
    const scroller = scrollerRef.current;
    readingPositionRef.current = scroller ? readFeedPosition(scroller, channelId) : undefined;
    void fetchNextPage({ cancelRefetch: false });
  }, [channelId, fetchNextPage, hasNextPage, isFetching]);

  const oldestSeq = messages.data?.messages[0]?.seq;
  // While something else of the feed loads, the older page waits for it. A refresh that starts just
  // then takes the place of the request (a connect of the socket does): it is sent once more after.
  const loadOlderSoon = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage) return;
    deferredOlderRef.current = { channelId, oldestSeq };
    loadOlder();
  }, [channelId, hasNextPage, isFetchingNextPage, loadOlder, oldestSeq]);

  useEffect(() => {
    if (isFetching || deferredOlderRef.current === undefined) return;
    const deferred = deferredOlderRef.current;
    deferredOlderRef.current = undefined;
    const scroller = scrollerRef.current;
    if (
      deferred.channelId === channelId &&
      deferred.oldestSeq === oldestSeq &&
      scroller &&
      scroller.scrollTop <= LOAD_OLDER_THRESHOLD_PX &&
      !isAtBottom(scroller) &&
      !isFetchNextPageError
    ) {
      loadOlder();
    }
  }, [channelId, isFetching, isFetchNextPageError, loadOlder, oldestSeq]);

  // The position kept across a prepend is the one the reader sees when the older page lands. The
  // one read when the request starts can be stale: Home or a fling reaches the top before the list
  // renders the rows there, and no scroll event follows to read it again. So while an older page
  // loads, the position is read on every frame; the last one before the page commits is kept.
  useLayoutEffect(() => {
    if (!messages.isFetchingNextPage) return;
    let frame = 0;
    const track = () => {
      const scroller = scrollerRef.current;
      const position = scroller ? readFeedPosition(scroller, channelId) : undefined;
      if (position) readingPositionRef.current = position;
      frame = requestAnimationFrame(track);
    };
    frame = requestAnimationFrame(track);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [channelId, messages.isFetchingNextPage]);

  /** Ends the keeping of the position after a prepend. */
  const stopRestoreRef = useRef<(() => void) | null>(null);
  const previousOldestRef = useRef<{ channelId: string; seq: string | undefined } | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    // Both refs outlive a channel switch (only the list is keyed by channel): a position or an
    // oldest seq recorded in another channel is never compared with or applied to this one.
    const recorded = previousOldestRef.current;
    const previous = recorded?.channelId === channelId ? recorded.seq : undefined;
    previousOldestRef.current = { channelId, seq: oldestSeq };
    if (readingPositionRef.current?.channelId !== channelId) readingPositionRef.current = undefined;
    if (messages.isFetchingNextPage) return;

    const anchor = readingPositionRef.current;
    readingPositionRef.current = undefined;
    const scroller = scrollerRef.current;
    if (!anchor || !scroller || !oldestSeq || !previous || BigInt(oldestSeq) >= BigInt(previous)) {
      return;
    }

    // Rows of different heights are measured over successive frames after a prepend. Only that shift
    // is compensated: once the user starts scrolling, the position is theirs and is left alone.
    let frame = 0;
    let attempts = 0;
    const userInput = new AbortController();
    const stop = () => {
      cancelAnimationFrame(frame);
      userInput.abort();
    };
    for (const type of USER_SCROLL_EVENTS) {
      scroller.addEventListener(type, stop, { passive: true, signal: userInput.signal });
    }
    const restore = () => {
      const row = scroller.querySelector(`[data-message-seq="${anchor.seq}"]`);
      if (row) {
        const drift =
          row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
        if (Math.abs(drift) > 1) scroller.scrollTop += drift;
      } else if (attempts === 1) {
        const index = rows.findIndex(
          (feedRow) => feedRow.status === 'confirmed' && feedRow.message.seq === anchor.seq,
        );
        if (index >= 0) scrollListTo({ index, align: 'start', offset: -anchor.top });
      }
      attempts += 1;
      if (attempts < RESTORE_FRAMES) {
        frame = requestAnimationFrame(restore);
      } else {
        stop();
      }
    };
    frame = requestAnimationFrame(restore);
    stopRestoreRef.current = stop;
    return stop;
  }, [channelId, messages.isFetchingNextPage, oldestSeq, rows, scrollListTo]);

  // An own send lands at the end of the live feed: the unread window gives way to it.
  const windowSendCountRef = useRef(sendCount);
  useEffect(() => {
    if (windowSendCountRef.current === sendCount) return;
    windowSendCountRef.current = sendCount;
    leaveWindowAt();
  }, [sendCount, leaveWindowAt]);

  /** The size of the feed at its last scroll, and when the height of its rows last changed. */
  const feedSizeRef = useRef<{ list: HTMLElement; content: number; viewport: number } | null>(null);
  const resizedAtRef = useRef(Number.NEGATIVE_INFINITY);
  /** The last row when the height of the rows last changed: a new one is followed as an arrival. */
  const measuredLastRef = useRef<string | undefined>(undefined);
  /** Cancels the second step of a follow (`followNewest`) that has not run yet. */
  const pendingFollowRef = useRef<(() => void) | null>(null);
  const seenSendCountRef = useRef(sendCount);
  const seenLiveSeqsRef = useRef<
    { through: bigint; ahead: Set<bigint>; oldest: bigint | undefined } | undefined
  >(undefined);
  const unseenStore = getNewMessagesStore(queryClient, channelId);
  const unseenCount = useStore(unseenStore, (state) => state.count);
  // A feed shorter than its viewport never scrolls, so scrolling up cannot ask for history: it
  // gets a button instead. Keyed by channel, like `unseenIn`.
  const [fitsIn, setFitsIn] = useState<string | null>(null);
  const fitsViewport = fitsIn === channelId;

  // The edited message was deleted elsewhere and the feed now shows its tombstone (a refetch, a
  // focus, a reconnect): there is nothing left to save, so the editor closes.
  const editedDeleted =
    editingId !== undefined &&
    confirmed.some((message) => message.id === editingId && message.deletedAt !== null);
  useEffect(() => {
    if (editedDeleted) closeEditor(editingId);
  }, [editedDeleted, editingId, closeEditor]);

  // The reader asked for the end (an own message, the "new messages" button): what they did in the
  // feed before that no longer explains its scrolls.
  const forgetReaderInput = () => {
    readerInputAtRef.current = Number.NEGATIVE_INFINITY;
    readerLeavingAtRef.current = Number.NEGATIVE_INFINITY;
  };

  const readerIsLeaving = () => performance.now() - readerLeavingAtRef.current < READER_SCROLL_MS;

  /**
   * Whether the feed only lost height at its end: by its height before, it still stands there. The
   * unread bar or a growing composer takes more than the slack, and the browser cuts the offset
   * when rows turn out shorter in the same frame, so the feed can look scrolled up. A scroll up of
   * the reader's wins: with other input just before (a scrollbar, a click) the offset must be
   * at that end, up to rounding.
   */
  const onlyLostHeight = (list: HTMLElement): boolean => {
    const size = knownSizeRef.current;
    if (size?.list !== list || size.viewport <= list.clientHeight || readerIsLeaving())
      return false;
    const byReader = performance.now() - readerInputAtRef.current < READER_SCROLL_MS;
    const gapBefore = list.scrollHeight - list.scrollTop - size.viewport;
    return byReader ? gapBefore < 1 : gapBefore <= AT_BOTTOM_SLACK_PX;
  };

  /** Notes a scroll of the reader's since the offset was last known: up, they have left the end. */
  const noteReaderScroll = (list: HTMLElement) => {
    const known = knownTopRef.current;
    knownTopRef.current = list.scrollTop;
    const size = knownSizeRef.current;
    const lostHeight = onlyLostHeight(list);
    noteSize(list);
    // Content that got shorter moves the offset up too: the old one lies beyond the end then.
    const cutOff = known > list.scrollHeight - list.clientHeight + 1;
    if (list.scrollTop < known && !cutOff && !lostHeight && !isAtBottom(list)) {
      atBottomRef.current = false;
      // Content that got shorter and grew again can look the same, and the list's repeat puts that
      // right. So only a scroll in a feed of the same size counts here, and not one to where the
      // feed ended before: a page that drops an old row for a new one goes back and forth.
      if (
        size?.content === list.scrollHeight &&
        size.viewport === list.clientHeight &&
        Math.abs(list.scrollTop - previousEndRef.current) > 1
      ) {
        overtakeListScroll();
      }
      pendingFollowRef.current?.();
    } else if (list.scrollTop > known && isAtBottom(list)) {
      readerLeavingAtRef.current = Number.NEGATIVE_INFINITY;
    }
  };

  // Messages in a burst, or the unread bar taking its height, leave the feed short of its end for a
  // moment, and Virtuoso corrects its offset by sizes that are already old, up as well as down. The
  // reader did not leave the end then: they touched nothing, and the feed is still settling. Any
  // other scroll (a find in the page, a screen reader) is the reader's, with no input to tell it by:
  // the list did not make it.
  const staysAtBottom = (list: HTMLElement): boolean => {
    const before = feedSizeRef.current;
    feedSizeRef.current = measureFeed(list);
    const now = performance.now();
    const lostHeight = onlyLostHeight(list);
    noteReaderScroll(list);
    if (openingOnTargetRef.current) return false;
    // A message can grow with no scroll to tell it by, so an old change of size says nothing.
    const resized =
      now - resizedAtRef.current < SETTLE_MS &&
      before?.list === list &&
      (before.content !== list.scrollHeight || before.viewport !== list.clientHeight);
    const followed = now - followedAtRef.current < SETTLE_MS;
    const settling = resized || followed;
    const byReader = now - readerInputAtRef.current < READER_SCROLL_MS;
    if (!atBottomRef.current || (!lostHeight && (byReader || readerIsLeaving() || !settling))) {
      const atEnd = isAtBottom(list);
      // The input that brought the reader to the end does not explain the scrolls after it. While
      // the feed is being followed, it was the list that came back, and the reader may be leaving.
      if (atEnd && !atBottomRef.current && !followed) forgetReaderInput();
      return atEnd;
    }
    // To the very end, not just near it: a scroll animation still running can stop in between. Only
    // through the list itself: it corrects its own offset when a full page drops its oldest row, and
    // would undo any other scroll in every frame.
    if (list.scrollHeight - list.scrollTop - list.clientHeight > 1) {
      followedAtRef.current = now;
      scrollListTo({ index: 'LAST', align: 'end' });
    }
    return true;
  };

  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );
  const ownName = me.data?.name ?? t('unknownAuthor');

  // The clicked row button is about to disappear (the row turns pending or leaves the feed).
  const focusComposer = () => {
    if (!onFocusComposer?.()) scrollerRef.current?.focus();
  };

  // A jump the reader asked for ends a follow still pending from an arrival. It moves the feed at
  // once, so where the feed stands then says whether it left the end: a jump to the last message, or
  // in a short feed, does not, and no scroll event would tell.
  const jumpInFeed = useCallback(
    (location: FlatIndexLocationWithAlign) => {
      pendingFollowRef.current?.();
      // The reader is on the way to another place than the one they had before older rows came.
      stopRestoreRef.current?.();
      openingOnTargetRef.current = false;
      scrollListTo(location);
      if (scrollerRef.current) atBottomRef.current = isAtBottom(scrollerRef.current);
    },
    [scrollListTo],
  );

  const goToFirstUnread = () => {
    const { unread } = unreadTarget;
    const local = readThrough.getState();
    // Like the bar's count: from where this visit has read, ahead of the server's answer.
    const ahead =
      unread && local?.channelId === channelId && BigInt(local.seq) > BigInt(unread.lastReadSeq);
    const seq = firstUnreadPosition(
      ahead ? { ...unread, lastReadSeq: local.seq } : unread,
      loadedUnreadRows,
      currentUserId,
    );
    if (seq === null) return;
    giveUpLink();
    setFocusUnreadRequest({ channelId, seq });
    const index = rows.findIndex((row) => row.status === 'confirmed' && row.message.seq === seq);
    if (index < 0) {
      unreadTarget.open(seq);
      // The reader's own choice: a refresh that confirms the link's message does not take it back.
      setShownTarget((target) => target && { ...target, unconfirmed: false });
      return;
    }
    // Already in the live feed: no window, which would miss the messages that arrive meanwhile.
    if (inUnreadWindow) {
      atBottomRef.current = false;
      setLiveAnchor({ channelId, seq, align: 'start' });
      leaveUnreadWindow();
    } else {
      jumpInFeed({ index, align: 'start' });
    }
  };

  useEffect(() => {
    if (focusUnreadRequest?.channelId !== channelId) return undefined;
    // The live rows shown while the window loads do not have the row.
    const scroller = inUnreadWindow ? (showWindow ? windowScroller : null) : scrollerElement;
    if (!scroller) return undefined;
    let attempts = 0;
    let frame = 0;
    const focusRow = () => {
      if (isTyping()) {
        setFocusUnreadRequest(null);
        return;
      }
      const row = scroller.querySelector<HTMLElement>(
        `[data-message-seq="${focusUnreadRequest.seq}"]`,
      );
      // The panel of pins hides the page from a screen reader until it has closed.
      if (!row?.closest('[aria-hidden="true"]')) row?.focus({ preventScroll: true });
      // A list that is only opening keeps its rows hidden, and those take no focus yet.
      if (row && document.activeElement === row) {
        // One that opens on a link or a pin finds out by itself where it stands.
        if (!inUnreadWindow && !openingOnTargetRef.current) {
          atBottomRef.current = isAtBottom(scroller);
        }
        setFocusUnreadRequest(null);
        return;
      }
      attempts += 1;
      if (attempts < 120) {
        frame = requestAnimationFrame(focusRow);
      } else {
        scroller.focus();
        setFocusUnreadRequest(null);
      }
    };
    frame = requestAnimationFrame(focusRow);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [
    channelId,
    focusUnreadRequest,
    inUnreadWindow,
    showWindow,
    scrollerElement,
    windowScroller,
    windowMessages,
  ]);

  // At the end nothing new waits below. From the store: an arrival may have been counted since the
  // last render. In a history page the counted messages are not in the feed, and the count stays.
  const noteEndReached = useCallback(() => {
    if (unseenStore.getState().isReadingHistory) unseenStore.setState({ isReadingHistory: false });
    if (messages.data?.isViewingHistory !== true && unseenStore.getState().count > 0)
      unseenStore.getState().clear();
  }, [messages.data?.isViewingHistory, unseenStore]);

  const scrollToNewest = useCallback(() => {
    openingOnTargetRef.current = false;
    scrollListTo({ index: 'LAST', align: 'end' });
    atBottomRef.current = true;
    const list = scrollerRef.current;
    feedSizeRef.current = list && measureFeed(list);
    // When a dropped old row was taller than the new one, the browser itself moved the offset up to
    // the new end, and its scroll event is still to come: by then the next row may stand below.
    if (list) knownTopRef.current = Math.min(knownTopRef.current, list.scrollTop);
    followedAtRef.current = performance.now();
    unseenStore.setState({ isReadingHistory: false });
    unseenStore.getState().clear();
  }, [scrollListTo, unseenStore]);

  // The reader asked for the newest messages. A window that has not loaded is given up: it would
  // take them away again. A history page does not have the newest messages, so it is left too.
  const goToLatest = () => {
    giveUpLink();
    setFocusUnreadRequest(null);
    if (windowMissing) leaveWindowAt();
    if (viewingHistory) {
      returnToLatestMessages(queryClient, channelId);
    } else {
      forgetReaderInput();
      scrollToNewest();
    }
  };

  const followNewest = useCallback(() => {
    scrollToNewest();
    const scroller = scrollerRef.current;
    if (!scroller) return;

    // The first scroll can use the previous height before Virtuoso lays out the new row.
    const userInput = new AbortController();
    const frame = requestAnimationFrame(() => {
      userInput.abort();
      if (
        scrollerRef.current === scroller &&
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 1
      ) {
        scrollToNewest();
      }
    });
    const cancel = () => {
      cancelAnimationFrame(frame);
      userInput.abort();
    };
    pendingFollowRef.current = cancel;
    for (const type of USER_SCROLL_EVENTS) {
      scroller.addEventListener(type, cancel, { passive: true, signal: userInput.signal });
    }
    return cancel;
  }, [scrollToNewest]);

  useEffect(() => {
    if (!scrollerElement) return undefined;
    let touchY: number | undefined;
    const onInput = (event: Event) => {
      openingOnTargetRef.current = false;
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
      readerInputAtRef.current = down ? Number.NEGATIVE_INFINITY : performance.now();
      // Its scroll comes a frame later or more. In a feed shorter than its viewport none comes.
      const up =
        (event instanceof WheelEvent && event.deltaY < 0) ||
        fingerDown ||
        (event instanceof KeyboardEvent && SCROLL_UP_KEYS.has(event.key));
      if (down) {
        readerLeavingAtRef.current = Number.NEGATIVE_INFINITY;
      } else if (up && scrollerElement.scrollHeight > scrollerElement.clientHeight) {
        readerLeavingAtRef.current = performance.now();
        overtakeListScroll();
      }
    };
    // A finger that moves slowly is still the reader's long after it touched the feed.
    const types = [...USER_SCROLL_EVENTS, 'touchmove'];
    for (const type of types) scrollerElement.addEventListener(type, onInput, { passive: true });
    return () => {
      for (const type of types) scrollerElement.removeEventListener(type, onInput);
    };
  }, [scrollerElement]);

  // The unread bar, a growing composer or the window take height from the feed, and nothing scrolls
  // then: a reader at the end must not lose the last message. Measured after the layout, which
  // Virtuoso's own `scrollToIndex` does not know yet.
  useEffect(() => {
    if (!scrollerElement || typeof ResizeObserver === 'undefined') return undefined; // jsdom
    let height = scrollerElement.clientHeight;
    const observer = new ResizeObserver(() => {
      if (scrollerElement.clientHeight === height) return;
      height = scrollerElement.clientHeight;
      if (!atBottomRef.current || readerIsLeaving()) {
        // This height explains no later scroll (`onlyLostHeight`).
        noteSize(scrollerElement);
        return;
      }
      followedAtRef.current = performance.now();
      scrollToEnd(scrollerElement);
    });
    observer.observe(scrollerElement);
    return () => {
      observer.disconnect();
    };
  }, [noteSize, scrollerElement]);

  useEffect(
    () => () => {
      unseenStore.setState(unseenStore.getInitialState());
    },
    [unseenStore],
  );

  // A newly mounted virtual list opens at its newest message, or on the one a link names.
  useEffect(() => {
    atBottomRef.current = !opensOnTargetRef.current;
    readerLeavingAtRef.current = Number.NEGATIVE_INFINITY;
    seenLiveSeqsRef.current = undefined;
    unseenStore.setState({
      seenThrough: undefined,
      seenAhead: unseenStore.getInitialState().seenAhead,
      isReadingHistory: false,
    });
  }, [hasFeedError, messages.isPending, unseenStore]);

  useEffect(() => {
    const justSent = seenSendCountRef.current !== sendCount;
    seenSendCountRef.current = sendCount;
    if (justSent) forgetReaderInput();
    const cancelOwnFollow = justSent ? followNewest() : undefined;
    if (viewingHistory || !messages.data) return cancelOwnFollow;

    const newest = confirmed.at(-1);
    const newestSeq = newest ? BigInt(newest.seq) : 0n;
    const oldest = confirmed[0];
    const oldestSeq = oldest ? BigInt(oldest.seq) : undefined;

    const seen = seenLiveSeqsRef.current;
    if (!seen) {
      // Rows on the initial page are already known when the reader opens the feed.
      seenLiveSeqsRef.current = { through: newestSeq, ahead: new Set(), oldest: oldestSeq };
      unseenStore.setState({ seenThrough: newestSeq, seenAhead: new Set() });
      return cancelOwnFollow;
    }

    // Keep the sequences above a gap until it fills. A later refetch can then count the
    // missing row even when the newest sequence did not change. A row older than every row
    // loaded before is history read by scrolling up, not an arrival.
    const arrivals = confirmed.filter((message) => {
      const seq = BigInt(message.seq);
      if (seq <= seen.through || seen.ahead.has(seq)) return false;
      if (seen.oldest !== undefined && seq < seen.oldest) return false;
      seen.ahead.add(seq);
      return true;
    });
    seen.oldest = oldestSeq;
    // A refresh replaced the live window with a newer one (100..149 after 1..20): the rows in
    // between come back only as history, so the gap below the window no longer holds the
    // boundary back.
    if (oldestSeq !== undefined && oldestSeq > seen.through + 1n) {
      seen.through = oldestSeq - 1n;
      for (const seq of seen.ahead) if (seq <= seen.through) seen.ahead.delete(seq);
    }
    while (seen.ahead.delete(seen.through + 1n)) seen.through += 1n;
    unseenStore.setState({ seenThrough: seen.through, seenAhead: new Set(seen.ahead) });
    if (arrivals.length === 0 || justSent) return cancelOwnFollow;

    // A pull request message is signed by a stand-in (UL-332): it is nobody's own send.
    const ownArrived = arrivals.some(
      (message) => message.authorId === currentUserId && message.pullRequest === undefined,
    );
    if (ownArrived) forgetReaderInput();
    // The reader's input is known before its scroll: a follow in between would undo a big step up.
    if ((atBottomRef.current || ownArrived) && !readerIsLeaving()) {
      return followNewest();
    }
    unseenStore.setState(({ count }) => ({ count: count + arrivals.length }));
  }, [
    confirmed,
    currentUserId,
    followNewest,
    messages.data,
    sendCount,
    unseenStore,
    viewingHistory,
  ]);

  const timeAccessoriesOf = (message: MessageResponse) => {
    if (message.deletedAt !== null) return null;
    const index =
      (message.editedAt !== null ? 4 : 0) +
      (pinnedIds.has(message.id) ? 2 : 0) +
      (savedIds.has(message.id) ? 1 : 0);
    return accessories[index];
  };

  // Virtuoso makes that scroll a few frames after it has measured its first rows.
  useEffect(() => {
    if (!scrollerElement) return undefined;
    let frames = 0;
    let frame = 0;
    const count = () => {
      frames += 1;
      if (frames < OPENING_FRAMES) frame = requestAnimationFrame(count);
      else listOpeningRef.current = false;
    };
    frame = requestAnimationFrame(count);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [scrollerElement]);

  // Once the target is in the loaded rows, show it in the middle of the viewport and highlight it,
  // once per link (`?message=`, UL-250) or press of a pin (UL-865). A list that is only being
  // mounted opens on it: the list's own first scroll comes some frames later and would undo any
  // other (UL-859). One that is still opening somewhere else, with the cached rows of an earlier
  // visit, is mounted anew for it. A pin among the rows of the open window is shown there, unless
  // the window has reached the live feed's end and would hand over to it just then.
  // Once the lookup has failed for good, only Retry goes to it: the reader may scroll there alone.
  const lookupFailed = link.notice === 'failed' && !link.retrying && !link.offline;
  // Changes when the list has to open anew: on the target, or at its end without it.
  const [listRevision, setListRevision] = useState(0);
  if (shownTarget !== null && shownTarget.key !== targetKey) {
    // The address moved on: browser Back to the same link shows its message again.
    setShownTarget(null);
    setLiveAnchor((anchor) => (anchor?.align === 'center' ? null : anchor));
  } else if (accessDenied) {
    // A refusal the unread window has received stays in force: leaving the window would forget it
    // and show the cached messages again.
  } else if (shownTarget === null && targetKey !== null && !link.done && !lookupFailed) {
    const isTarget = (message: MessageResponse) => message.id === targetId;
    const inFeed = confirmed.find(isTarget);
    const keepsWindow = isPin && showWindow && (unreadWindow.hasNextPage || !inFeed);
    const inWindow = keepsWindow ? windowMessages?.find(isTarget) : undefined;
    const found = inWindow ?? inFeed;
    if (isPin && found) setFocusUnreadRequest({ channelId, seq: found.seq });
    if (inWindow) {
      const { seq } = inWindow;
      setShownTarget({ key: targetKey, seq, place: 'window', unconfirmed: false });
      setWindowPin({ windowId, key: targetKey, seq });
    } else if (inFeed) {
      const { seq } = inFeed;
      const reopensList = liveShownRef.current === channelId && listOpeningRef.current;
      if (reopensList) setListRevision((revision) => revision + 1);
      const opensList = reopensList || liveShownRef.current !== channelId;
      // An open window has been decided on already.
      const unconfirmed = unreadTarget.pending && !inUnreadWindow;
      setShownTarget({ key: targetKey, seq, place: opensList ? 'newList' : 'list', unconfirmed });
      if (opensList) setLiveAnchor({ channelId, seq, align: 'center' });
      // The target wins over the unread window; the unread bar leads to the first unread message.
      if (!unconfirmed) leaveUnreadWindow();
    }
  } else if (shownTarget?.unconfirmed && !unreadTarget.pending) {
    if (confirmed.some((message) => message.id === targetId)) {
      setShownTarget({ ...shownTarget, unconfirmed: false });
      leaveUnreadWindow();
    } else {
      // Too many messages came since that visit: the window around the message takes over (UL-861).
      setShownTarget(null);
      setLiveAnchor(null);
      setListRevision((revision) => revision + 1);
    }
  }
  // A link stays in the address, and so does the mark on its message. That of a pin fades.
  const highlightedId = shownTarget === null || isPin ? undefined : targetId;
  // Not a new start: a message missing below a loaded one (42 came before 41) is still to come.
  const takeAsKnown = useCallback((loaded: readonly MessageResponse[]) => {
    const seen = seenLiveSeqsRef.current;
    for (const message of loaded) {
      const seq = BigInt(message.seq);
      if (seen && seq > seen.through) seen.ahead.add(seq);
    }
  }, []);
  // The new list stands at its end from the start: a message that comes before its first scroll is
  // followed, not counted. One that opens on the target has only rows known from the start.
  useLayoutEffect(() => {
    if (listRevision === 0) return;
    if (opensOnTargetRef.current) {
      takeAsKnown(confirmedRef.current);
      return;
    }
    atBottomRef.current = true;
    unseenStore.setState({ isReadingHistory: false });
  }, [listRevision, takeAsKnown, unseenStore]);
  // The same for the list a link held back (UL-861): what came meanwhile is there as it opens.
  const heldRef = useRef(false);
  useLayoutEffect(() => {
    if (heldRef.current && !holdsFeed) takeAsKnown(confirmed);
    heldRef.current = holdsFeed;
  }, [confirmed, holdsFeed, takeAsKnown]);

  // An open feed is there to read while a link is looked up (UL-861): whoever scrolls it is not taken
  // away by a late answer. A press of Retry and another link start over.
  useReaderScroll(
    showWindow ? windowScroller : scrollerElement,
    link.resolving || link.notice === 'failed'
      ? `${targetKey ?? ''}:${String(link.retries)}`
      : null,
    () => {
      const inNotice = document.activeElement?.closest('[data-link-notice]') != null;
      // The notice goes away with the link, and the focus of a pressed Retry with it.
      if (giveUpLink() && inNotice) {
        (showWindow ? windowScroller : scrollerElement)?.focus({ preventScroll: true });
      }
    },
  );

  // A message that is not in the live feed: the window opens around it with the page the api has
  // answered with. Before the paint, so the rows on screen are replaced in one step.
  const {
    found: linkFound,
    changes: linkChanges,
    withReactions: withLinkReactions,
    markOpened: markLinkOpened,
  } = link;
  const confirmedNowRef = useRef(confirmed);
  confirmedNowRef.current = confirmed;
  const openWindowRef = useRef(unreadTarget.open);
  openWindowRef.current = unreadTarget.open;
  /** The link whose Retry was pressed. */
  const linkRetriedRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    // Signed out in another tab meanwhile: the answer is not for whoever is next.
    if (linkFound?.sessionStamp !== getSessionStamp()) return;
    markLinkOpened(linkFound.seq);
    const { page } = linkFound;
    // The api may have read the page before an edit, a delete or a reaction already told of.
    const messages = withNewerCopies(
      withLinkReactions(linkFound),
      confirmedNowRef.current,
      linkChanges(),
    );
    openWindowRef.current(linkFound.seq, { ...page, messages });
    // The pressed Retry goes away, and so does the panel of pins: the row takes the focus.
    if (isPin || linkRetriedRef.current === targetKey) {
      setFocusUnreadRequest({ channelId, seq: linkFound.seq });
    }
    linkRetriedRef.current = null;
  }, [channelId, isPin, linkChanges, linkFound, markLinkOpened, targetKey, withLinkReactions]);

  // A message taller than the feed is shown from its start, once per link as well: a list mounted
  // later opens somewhere else.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const shownKey = shownTarget?.key ?? null;
  const jumpsInList = shownTarget?.place === 'list';
  useEffect(() => {
    if (shownKey === null || !jumpsInList) return undefined;
    // Not at the end from now on: a message that comes in this frame is not followed. The scroll
    // itself waits for the list, which first moves by the height of older rows that came with the
    // target. Rows that come meanwhile do not put it off.
    pendingFollowRef.current?.();
    atBottomRef.current = false;
    const frame = requestAnimationFrame(() => {
      const index = rowsRef.current.findIndex(
        (row) => row.status === 'confirmed' && row.message.id === targetId,
      );
      if (index >= 0) jumpInFeed({ index, align: 'center' });
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [jumpInFeed, jumpsInList, shownKey, targetId]);

  const startShownRef = useRef<string | null>(null);
  // The window does the same for a pin of its own.
  const shownInWindow = shownTarget?.place === 'window';
  useEffect(() => {
    if (shownKey === null || shownInWindow) startShownRef.current = shownKey;
    if (!scrollerElement || targetId === undefined || startShownRef.current === shownKey) {
      return undefined;
    }
    return showStartOfTallRow(
      scrollerElement,
      `[data-message-id="${targetId}"]`,
      () => {
        const index = rowsRef.current.findIndex(
          (row) => row.status === 'confirmed' && row.message.id === targetId,
        );
        if (index >= 0) jumpInFeed({ index, align: 'start' });
      },
      () => {
        startShownRef.current = shownKey;
      },
    );
  }, [jumpInFeed, scrollerElement, shownInWindow, shownKey, targetId]);

  // A feed that opened on the target can stand at one of its ends with no scroll event to tell of
  // it: at the bottom (a short feed, a target among the last messages) new messages are followed, at
  // the top the older ones are loaded. Looked at once its rows have been measured: before that every
  // list looks shorter than its viewport.
  const openedWithRef = useRef<{ list: HTMLElement; newestSeq: string | undefined } | null>(null);
  useEffect(() => {
    if (!scrollerElement || !openingOnTargetRef.current) return undefined;
    if (openedWithRef.current?.list !== scrollerElement) {
      openedWithRef.current = { list: scrollerElement, newestSeq: newestLiveSeq };
    }
    const { newestSeq } = openedWithRef.current;
    // No scroll event may tell this either. A new message must not push the target's row out of a
    // full page meanwhile, as it does while the reader is at the end.
    unseenStore.setState({ isReadingHistory: true });
    let frame = 0;
    let frames = 0;
    const settle = () => {
      const settledAt = Math.max(resizedAtRef.current, listMountedAtRef.current) + SETTLE_MS;
      frames += 1;
      if (frames < OPENING_FRAMES || performance.now() < settledAt) {
        frame = requestAnimationFrame(settle);
        return;
      }
      openingOnTargetRef.current = false;
      if (atBottomRef.current) return;
      if (isAtBottom(scrollerElement)) {
        atBottomRef.current = true;
        noteEndReached();
      } else if (
        newestSeq !== undefined &&
        newestSeq !== newestLiveSeq &&
        showsEndOf(scrollerElement, newestSeq) &&
        !readerIsLeaving()
      ) {
        // It opened at its end, and the messages that came meanwhile stand below.
        followNewest();
      } else if (scrollerElement.scrollTop <= LOAD_OLDER_THRESHOLD_PX) {
        loadOlderSoon();
      }
    };
    frame = requestAnimationFrame(settle);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [followNewest, loadOlderSoon, newestLiveSeq, noteEndReached, scrollerElement, unseenStore]);

  const renderFeedRow = (row: FeedRow) => {
    if (row.status === 'confirmed') {
      const message = row.message;
      return editingId === message.id && !editing.isLeft ? (
        <div className="px-3 py-2">
          <MessageEditor editing={editing} />
        </div>
      ) : (
        <MessageRow
          message={message}
          tabIndex={-1}
          className={
            message.id === highlightedId
              ? 'bg-brand-subtle focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-inset'
              : 'focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-inset'
          }
          workspaceSlug={workspaceSlug}
          projectKey={channelProjectKey}
          authorName={memberNames.get(message.authorId) ?? t('unknownAuthor')}
          isOwnMessage={message.authorId === me.data?.id}
          actions={messageActions}
          onToggleReaction={isArchived ? undefined : handleToggleReaction}
          onAddReaction={isArchived ? undefined : setReactingTo}
          onOpenThread={openThreadOf}
          authorNames={memberNames}
          timeAccessories={timeAccessoriesOf(message)}
        />
      );
    }

    const message = {
      id: row.key,
      body: row.body,
      createdAt: new Date(row.createdAt).toISOString(),
    };

    if (row.status === 'pending') {
      return (
        <MessageRow
          message={message}
          workspaceSlug={workspaceSlug}
          projectKey={channelProjectKey}
          authorName={ownName}
          isOwnMessage
          timeAccessories={
            <Typography as="span" size="caption" color="text-muted">
              {t('sending')}
            </Typography>
          }
        />
      );
    }

    const reason = failureText(t, errorText, row.failure);
    // The live region below announces the failure once; the caption is not a second live source
    // (a row re-mounted by the virtual list would announce it again) and describes the buttons.
    const captionId = failureCaptionId(row);
    return (
      <MessageRow
        message={message}
        workspaceSlug={workspaceSlug}
        projectKey={channelProjectKey}
        authorName={ownName}
        isOwnMessage
        timeAccessories={
          <Typography as="span" size="caption" color="danger" id={captionId}>
            {t('notSent', { reason })}
          </Typography>
        }
      >
        <div className="flex items-center gap-2">
          {row.failure.retryable ? (
            <Button
              type="button"
              variant="secondary"
              size="s"
              aria-describedby={captionId}
              onClick={() => {
                // Flips the row to pending synchronously: a double click starts one request.
                if (!retryPendingChannelSend(channelId, row.clientMsgId)) return;
                send.mutate({
                  channelId,
                  data: {
                    clientMsgId: row.clientMsgId,
                    body: row.body,
                    ...(row.attachmentIds === undefined
                      ? {}
                      : { attachmentIds: [...row.attachmentIds] }),
                  },
                });
                focusComposer();
              }}
            >
              {tCommon('retry')}
            </Button>
          ) : row.draft ? (
            <Button
              type="button"
              variant="secondary"
              size="s"
              aria-describedby={captionId}
              onClick={() => {
                void copyTyped(row.draft?.text ?? row.body);
              }}
            >
              {tEditor('copyText')}
            </Button>
          ) : (
            <Typography as="span" size="caption" color="text-muted">
              {t('retryWontHelp')}
            </Typography>
          )}
          <Button
            type="button"
            variant="subtle"
            size="s"
            aria-describedby={captionId}
            onClick={() => {
              removeOutgoingMessage(queryClient, channelId, row.clientMsgId);
              outgoingHistoryRef.current = dropOutgoingHistory(
                outgoingHistoryRef.current,
                row.clientMsgId,
              );
              focusComposer();
            }}
          >
            {/* The server may have stored a send whose answer was lost: only hide that row. */}
            {t(row.failure.outcomeUnknown ? 'hide' : 'dismiss')}
          </Button>
        </div>
      </MessageRow>
    );
  };

  // One live source for send status, rendered in every branch at the same tree position: the first
  // send into an empty channel switches branches and must still be announced.
  const statusRegion = (
    <p role="status" aria-label={t('sendStatus')} className="sr-only">
      {announcement.value && announcement.channelId === channelId ? (
        <span key={announcement.id}>{announcementText(t, errorText, announcement.value)}</span>
      ) : null}
    </p>
  );

  // The Retry of a refused channel asks for its window again as well.
  const retryBusy = messages.isFetching || (inUnreadWindow && unreadWindow.isFetching);

  // The first-load state (loading, failed, offline) has its own live source, mounted in every
  // branch before the state changes: the visible loading and error screens replace each other, and a
  // live region that appears already filled is not reliably announced.
  let feedStatusText = '';
  // The reader has the rows of a window, whatever has become of the live feed.
  const readsWindow = showWindow && unreadWindow.data !== undefined;
  if (accessDenied || (firstLoadFailed && !readsWindow)) {
    feedStatusText =
      retryBusy && !messages.isPaused
        ? t('loading')
        : messages.isPaused
          ? `${t('loadFailed')} ${t('offlineHint')}`
          : t('loadFailed');
  } else if (!messages.data && !readsWindow) {
    feedStatusText = t('loading');
  } else if (windowMissing) {
    feedStatusText = t(windowFailed && !unreadWindow.isFetching ? 'loadFailed' : 'loading');
  } else if (link.resolving || link.retrying) {
    feedStatusText = t('loading');
  } else if (link.notice === 'notFound') {
    feedStatusText = t('linkNotFound');
  } else if (link.notice === 'failed') {
    feedStatusText = t(link.offline ? 'offlineHint' : 'loadFailed');
  }
  const hasLeftEdit = editing.isLeft && !accessDenied;
  const feedStatusRegion = (
    <p role="status" aria-label={t('feedStatus')} className="sr-only">
      {feedStatusText}
    </p>
  );

  // The dialogs live outside the feed branches: a transient load or access error swaps the feed
  // for its error screen, and a dialog rendered inside the feed would unmount with it — the
  // task draft would lose the user's edits when the retry succeeds. When access is gone for
  // good, the submit itself answers 403 and the dialog explains that.
  const dialogs = (
    <>
      <MessageDeleteDialog
        channelId={channelId}
        message={deletingMessage}
        foreignAuthorName={
          deletingMessage && deletingMessage.authorId !== currentUserId
            ? deletingMessage.pullRequest !== undefined
              ? tPullRequest('sender')
              : (memberNames.get(deletingMessage.authorId) ?? t('unknownAuthor'))
            : undefined
        }
        onClose={() => {
          setDeletingMessage(null);
        }}
        onDeleted={(deleted) => {
          forgetPinnedMessage(queryClient, channelId, deleted.id);
          closeEditor(deleted.id);
        }}
      />
      <ReactionPicker
        isShown={reactingTo !== null}
        mine={
          (showWindow ? (windowMessages ?? EMPTY_MESSAGES) : confirmed)
            .find((message) => message.id === reactingTo)
            ?.reactions?.filter((chip) => chip.mine)
            .map((chip) => chip.emoji) ?? []
        }
        onPick={(emoji, on) => {
          if (reactingTo !== null) handleToggleReaction(reactingTo, emoji, on);
        }}
        onClose={() => {
          setReactingTo(null);
        }}
      />
      {taskSource ? (
        <CreateTaskFromMessageDialog
          // Keyed per message: a new source message reinitializes the prefilled form.
          key={taskSource.id}
          workspaceSlug={workspaceSlug}
          sourceMessage={{ id: taskSource.id, body: taskSource.body }}
          channelProjectKey={channelProjectKey}
          isShown
          onClose={() => {
            setTaskSource(null);
          }}
          onCreated={(task) => {
            void appendTaskToMessage(queryClient, channelId, taskSource.id, task);
          }}
        />
      ) : null}
      {linkSource ? (
        <LinkMessageToTaskDialog
          key={linkSource}
          workspaceSlug={workspaceSlug}
          messageId={linkSource}
          channelProjectKey={channelProjectKey}
          isShown
          onClose={() => {
            setLinkSource(null);
          }}
        />
      ) : null}
      {decisionSource && channelProjectKey ? (
        <SaveDecisionDialog
          // Keyed per message: a new source message reinitializes the prefilled form.
          key={decisionSource.id}
          workspaceSlug={workspaceSlug}
          projectKey={channelProjectKey}
          sourceMessage={{ id: decisionSource.id, body: decisionSource.body }}
          isShown
          onClose={() => {
            setDecisionSource(null);
          }}
        />
      ) : null}
      {forwardSource ? (
        <ForwardMessageDialog
          key={forwardSource.id}
          workspaceSlug={workspaceSlug}
          source={{ channelId, type: channelType, projectKey: channelProjectKey }}
          message={forwardSource}
          isShown
          onClose={() => {
            setForwardSource(null);
          }}
        />
      ) : null}
    </>
  );

  const withStatus = (feed: ReactNode) => (
    <MentionsProvider value={mentionDirectory}>
      {statusRegion}
      {feedStatusRegion}
      <ChannelUnreadAbove
        key={`unread-above:${channelId}`}
        channelId={channelId}
        scroller={activeReadScroller}
        unread={unreadTarget.unread}
        messages={loadedUnreadRows}
        currentUserId={currentUserId}
        liveReachesEnd={messages.data !== undefined && !viewingHistory}
        readThrough={readThrough}
        onGo={goToFirstUnread}
      />
      <LinkedMessageNotice
        notice={accessDenied ? null : link.notice}
        offline={link.offline}
        retrying={link.retrying}
        onRetry={() => {
          linkRetriedRef.current = targetKey;
          link.retry();
        }}
        onDismiss={() => {
          link.close();
          // The pressed button goes away with the notice.
          (windowScroller ?? scrollerElement)?.focus();
        }}
        onHeightChange={(delta) => {
          // The rows stay where they are on the screen: nothing moves under a finger or an eye. A
          // live feed at its end keeps its end by itself, a list only being mounted opens later.
          const list = showWindow ? windowScroller : scrollerElement;
          if (!list || (!showWindow && atBottomRef.current)) return;
          list.scrollTop += delta;
        }}
      />
      <div className={cn('flex flex-1 flex-col', hasLeftEdit ? 'min-h-12' : 'min-h-0')}>{feed}</div>
      {hasLeftEdit ? (
        // Left here before going to another channel. Under the feed from the first render on, in
        // whatever state the feed is: its row may be far from the place the channel opens at.
        // Where the column is short (a phone with its keyboard), it gives way and the feed keeps a row.
        <div className="flex min-h-0 flex-col border-t border-line px-3 py-2">
          <MessageEditor editing={editing} />
        </div>
      ) : null}
      {dialogs}
    </MentionsProvider>
  );

  // Said anew by a render that shows the live list: not by one with the window or a loading screen.
  opensOnTargetRef.current = false;
  if (showWindow && !accessDenied) {
    return withStatus(
      <UnreadWindowFeed
        key={`${channelId}:${windowSeq}:${String(unreadTarget.revision)}`}
        channelId={channelId}
        aroundSeq={windowSeq}
        feed={unreadWindow}
        currentUserId={currentUserId}
        renderRow={renderFeedRow}
        scrollerRef={setWindowScrollerElement}
        onLeave={leaveWindowAt}
        goTo={goToInWindow}
        centered={inJumpWindow || goToInWindow !== null}
        highlightSeq={highlightSeq}
        busy={link.resolving}
      />,
    );
  }

  // A first load that TanStack Query paused (the browser is offline) is not "loading": it falls
  // through to the error state below and resumes by itself when the network is back.
  if ((messages.isPending && !firstLoadFailed && rows.length === 0) || holdsFeed) {
    return withStatus(
      // Announced by the feed status region above.
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
        <Spinner size="l" aria-hidden />
        <Typography color="text-secondary">{t('loading')}</Typography>
      </div>,
    );
  }

  if (accessDenied || (!messages.data && rows.length === 0)) {
    return withStatus(
      <div className="flex min-h-0 flex-1 flex-col items-start justify-center gap-3">
        <Typography color="text-secondary">{t('loadFailed')}</Typography>
        {messages.isPaused ? (
          <Typography color="text-secondary">{t('offlineHint')}</Typography>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          loading={retryBusy}
          onClick={() => {
            void messages.refetch();
            if (inUnreadWindow) void unreadWindow.refetch();
          }}
        >
          {tCommon('retry')}
        </Button>
      </div>,
    );
  }

  if (rows.length === 0) {
    return withStatus(
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-center">
        <Typography weight="700">{t('emptyTitle')}</Typography>
        <Typography color="text-secondary">{t('emptyHint')}</Typography>
      </div>,
    );
  }

  // After the unread window: open at its last message when newer ones arrived meanwhile.
  const anchorIndex =
    liveAnchor?.channelId === channelId
      ? rows.findIndex((row) => row.status === 'confirmed' && row.message.seq === liveAnchor.seq)
      : -1;
  const liveStartIndex =
    anchorIndex >= 0 && anchorIndex < rows.length - 1
      ? { index: anchorIndex, align: liveAnchor?.align ?? ('end' as const) }
      : { index: 'LAST' as const, align: 'end' as const };
  opensAtEndRef.current = liveStartIndex.index === 'LAST';
  opensOnTargetRef.current = liveStartIndex.align === 'center';

  return withStatus(
    <div className="relative flex min-h-0 flex-1 flex-col">
      <Virtuoso
        // A reset to the latest page (a history-mode submit, "back to latest") is a fresh list:
        // it mounts at the newest end instead of keeping a scroll window that no longer exists.
        key={`${channelId}:${String(messages.isPending)}:${String(listRevision)}`}
        ref={listRef}
        scrollerRef={setScroller}
        role="log"
        aria-label={t('label')}
        className="min-h-0 flex-1 scroll-py-2 focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-inset"
        data={rows}
        firstItemIndex={firstItemIndex}
        initialTopMostItemIndex={liveStartIndex}
        computeItemKey={(_, row) => row.key}
        increaseViewportBy={{ top: 200, bottom: 200 }}
        totalListHeightChanged={(height) => {
          resizedAtRef.current = performance.now();
          const scroller = scrollerRef.current;
          const viewport = scroller?.clientHeight ?? 0;
          setFitsIn(viewport > 0 && height <= viewport ? channelId : null);
          if (!scroller) return;
          noteReaderScroll(scroller);
          // The last message can grow (a reaction, a preview) with no scroll to tell it by. The row
          // on screen has its new height already. Not through Virtuoso: it would scroll once more if
          // other rows change within 150 ms, also after the reader has left.
          const last = rows.at(-1)?.key;
          const sameLast = measuredLastRef.current === last;
          measuredLastRef.current = last;
          const gap = scroller.scrollHeight - scroller.scrollTop - viewport;
          if (sameLast && gap > 1 && atBottomRef.current && !readerIsLeaving()) {
            scrollToEnd(scroller);
          }
          // Rows shorter than estimated bring the end up to the reader, again with no scroll.
          // Looked at after the list has rendered the new height.
          if (atBottomRef.current || unseenStore.getState().count === 0) return;
          requestAnimationFrame(() => {
            // A list that is only being mounted, or is hidden, stands at 0.
            if (scrollerRef.current !== scroller || scroller.scrollTop === 0) return;
            if (atBottomRef.current || !isAtBottom(scroller)) return;
            atBottomRef.current = true;
            noteEndReached();
          });
        }}
        onFocus={(event) => {
          if (event.target !== event.currentTarget && event.target instanceof HTMLElement) {
            event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            // Only a focus that took the feed away from its end explains a scroll away from it.
            if (!isAtBottom(event.currentTarget)) {
              readerInputAtRef.current = performance.now();
              readerLeavingAtRef.current = performance.now();
            }
          }
        }}
        onScroll={(event) => {
          if (messages.isFetchingNextPage) {
            const position = readFeedPosition(event.currentTarget, channelId);
            if (position) readingPositionRef.current = position;
          }
          atBottomRef.current = staysAtBottom(event.currentTarget);
          const isReadingHistory = !atBottomRef.current;
          if (unseenStore.getState().isReadingHistory !== isReadingHistory) {
            unseenStore.setState({ isReadingHistory });
          }
          if (atBottomRef.current) noteEndReached();
          if (
            !atBottomRef.current &&
            event.currentTarget.scrollTop <= LOAD_OLDER_THRESHOLD_PX &&
            !isFetchNextPageError
          ) {
            loadOlderSoon();
          } else {
            deferredOlderRef.current = undefined;
          }
        }}
        itemContent={(_, row) => (
          <div>
            {row.key === dividerKey ? (
              <Separator tone="brand" section decorative={false} className="my-2 px-3">
                {t('newDivider')}
              </Separator>
            ) : null}
            <FeedRowFrame row={row} highlightSeq={highlightSeq}>
              {renderFeedRow(row)}
            </FeedRowFrame>
          </div>
        )}
      />
      {editingId !== undefined &&
      !editing.isLeft &&
      !confirmed.some((message) => message.id === editingId) ? (
        // The edited message left the loaded pages: the draft stays editable below the feed.
        <div className="border-t border-line px-3 py-2">
          <MessageEditor editing={editing} />
        </div>
      ) : null}
      {!messages.data ||
      messages.isFetchingNextPage ||
      messages.isFetchNextPageError ||
      (fitsViewport && hasNextPage) ? (
        <div className="absolute top-2 left-1/2 -translate-x-1/2">
          {!messages.data ? (
            // Only outgoing rows are shown: the history has not loaded yet (or failed to). The feed
            // status region announces both; Retry stays mounted (busy) while it refetches, so the
            // keyboard focus on it is kept.
            firstLoadFailed ? (
              <Button
                type="button"
                size="s"
                variant="secondary"
                loading={isFetching && !messages.isPaused}
                onClick={() => void messages.refetch()}
              >
                {t('retryLoad')}
              </Button>
            ) : (
              <Spinner size="s" aria-hidden />
            )
          ) : messages.isFetchingNextPage ? (
            <Spinner size="s" role="status" aria-label={t('loadingOlder')} />
          ) : (
            <Button
              type="button"
              size="s"
              variant="secondary"
              disabled={isFetching}
              onClick={loadOlder}
            >
              {t(messages.isFetchNextPageError ? 'retryOlder' : 'loadOlder')}
            </Button>
          )}
        </div>
      ) : null}
      {windowMissing || link.resolving ? (
        // Above the "new messages" button, which can show at the same time. The feed status region
        // announces both states.
        <div className="absolute bottom-14 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-md bg-surface px-2 py-1 shadow-md">
          {windowFailed ? (
            <>
              <Typography as="span" size="caption" color="text-secondary">
                {t('loadFailed')}
              </Typography>
              <Button
                type="button"
                size="s"
                variant="secondary"
                loading={unreadWindow.isFetching}
                onClick={() => void unreadWindow.refetch()}
              >
                {tCommon('retry')}
              </Button>
              <Button type="button" size="s" variant="subtle" onClick={goToLatest}>
                {t('backToLatest')}
              </Button>
            </>
          ) : (
            <Spinner size="s" aria-hidden />
          )}
        </div>
      ) : null}
      {unseenCount > 0 || viewingHistory ? (
        <Button
          type="button"
          size="s"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
          onClick={goToLatest}
        >
          <ArrowDown className="size-4" aria-hidden />
          {unseenCount > 0 ? t('newMessages', { count: unseenCount }) : t('backToLatest')}
        </Button>
      ) : null}
    </div>,
  );
}
