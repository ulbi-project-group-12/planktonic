'use client';

import { type KeyboardEvent, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { ArrowDown, Pencil, Trash2, X } from 'lucide-react';
import { MESSAGE_BODY_MAX_LENGTH, type ThreadReplyResponse } from '@app/contracts';
import { MessageRow, type MessageRowAction } from '@/entities/message';
import { useLoadedProjects } from '@/entities/project';
import { useAiOffered, useWorkspaceMembers } from '@/entities/workspace';
import { SuggestTasks } from '@/features/create-task-from-message';
import { SaveThreadDecision } from '@/features/save-decision';
import { getApiErrorCode, useApiErrorText, useAuthMe } from '@/shared/api';
import { cn } from '@/shared/lib';
import {
  Alert,
  Button,
  Conceal,
  Modal,
  Spinner,
  Textarea,
  Typography,
  UnconfirmedNotice,
  type MentionDirectory,
  MentionsProvider,
  WaitingNote,
} from '@/shared/ui';
import {
  removePendingChannelSend,
  retryPendingChannelSend,
  usePendingChannelSends,
} from '../model/composer-drafts';
import { buildFeedRows, type FeedRow } from '../model/outgoing-messages';
import {
  closeThread,
  threadDraftKey,
  threadQueryKey,
  useDeleteReply,
  useSendReply,
  useThread,
  useThreadCatchUp,
  useThreadUnavailable,
} from '../model/thread';
import { appendTaskToMessage } from '../model/messages';
import {
  bodyOf,
  getReplyEdit,
  nextKeptId,
  type ReplyEdit,
  setReplyEdit,
  useIsLeftEdit,
  useReplyEdit,
  useShowsEditOf,
} from '../model/kept-texts';
import { decodeMentions, keepPresentPicks } from '../model/mention-input';
import { useCloseDeletedReplyEdit, useSaveReplyEdit } from '../model/reply-editing';
import { useReadSince } from '../model/thread-read';
import { useRepeatedLink } from '../model/repeated-link';
import { useRecoverHidden, useUnconfirmed } from '../model/unconfirmed';
import { useThreadFollow } from '../model/use-thread-follow';
import { FailedSendNotice, useWaitStatus } from './failed-send-notice';
import { MessageComposer, type MentionSource } from './message-composer';
import { leftEditClass, leftEditFieldsClass } from './message-editor';

type ReplyRow = FeedRow<ThreadReplyResponse>;

const NO_REPLIES: readonly ThreadReplyResponse[] = [];

interface ThreadPanelProps {
  workspaceSlug: string;
  channelId: string;
  rootId: string;
  isArchived: boolean;
  /** The channel's managers (or workspace admins in a DM or group) may delete others' replies. */
  canModerate: boolean;
  /** A reply to scroll to and highlight (`?thread=…&message=…`, UL-841). */
  targetReplyId?: string | null;
  /** Whom the `@` suggestions of the reply composer offer: the channel's own (UL-841). */
  mentionSource?: MentionSource;
  /** The project of the channel, whose decisions the thread may join (UL-378); none in a DM or a group. */
  projectKey?: string | null;
  /**
   * The project "Suggest tasks" creates in (UL-410); `null` where it is not offered: a DM, a group,
   * or a deployment without the assistant.
   */
  suggestTasksIn?: string | null;
  /** A private channel: its tasks and decisions show the discussion to the whole project. */
  isPrivate?: boolean;
}

/**
 * The thread panel (UL-243): the root message, its replies oldest first, and a composer that
 * sends a reply with the feed's guarantees (pending and failed rows, Retry with the same key).
 * Replies never enter the channel feed: they live in the thread's own query cache.
 *
 * No virtualization: a thread is short next to a channel, and pages load forward on demand.
 * On a wide screen the panel sits beside the feed; on a narrow one it covers it (`ChannelView`).
 */
export function ThreadPanel({
  workspaceSlug,
  channelId,
  rootId,
  isArchived,
  canModerate,
  targetReplyId = null,
  mentionSource,
  projectKey = null,
  suggestTasksIn = null,
  isPrivate = false,
}: ThreadPanelProps) {
  const queryClient = useQueryClient();
  const t = useTranslations('chat.thread');
  const tFeed = useTranslations('chat.feed');
  const tCommon = useTranslations('common.actions');
  const tComposer = useTranslations('chat.composer');
  const errorText = useApiErrorText();
  const me = useAuthMe();
  const currentUserId = me.data?.id;
  const members = useWorkspaceMembers(workspaceSlug);
  const isAiOffered = useAiOffered(workspaceSlug);
  const thread = useThread(channelId, rootId);
  useThreadCatchUp(channelId, rootId);
  const send = useSendReply();
  const draftKey = threadDraftKey(rootId);
  // Beside the drafts: closing the panel (browser Back does too), another thread or another channel
  // keep the text, as in the feed (UL-841, UL-1040).
  const editing = useReplyEdit(rootId);
  const isLeft = useIsLeftEdit(draftKey, editing !== null);
  useShowsEditOf(draftKey);
  const pendingSends = usePendingChannelSends(draftKey);
  const waitStatus = useWaitStatus(pendingSends);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  // Opening the thread moves focus into it: on narrow screens the panel covers the feed, and the
  // action that opened it would otherwise leave focus under the overlay.
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);
  const [deleting, setDeleting] = useState<ThreadReplyResponse | null>(null);
  const unavailable = useThreadUnavailable(channelId, rootId, thread.error);
  // A refusal takes the thread away, and a confirmation open for one of its replies with it: it must
  // not come back with the thread.
  if (unavailable && deleting) setDeleting(null);
  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.userId, member.name])),
    [members.data],
  );
  const ownName = me.data?.name ?? tFeed('unknownAuthor');
  const mentionDirectory = useMemo<MentionDirectory>(
    () => ({ currentUserId, nameOf: (userId) => memberNames.get(userId.toLowerCase()) }),
    [memberNames, currentUserId],
  );
  const nameOf = (userId: string) => memberNames.get(userId) ?? tFeed('unknownAuthor');

  const replies = thread.data?.replies;
  useCloseDeletedReplyEdit(rootId, editing, replies ?? NO_REPLIES);
  const {
    shownId: highlightedId,
    isSeeking,
    missing: targetMissing,
    dismissMissing,
  } = useReplyTarget({ channelId, rootId, thread, targetId: targetReplyId, panelRef });
  const unconfirmed = useUnconfirmed(workspaceSlug, channelId, threadQueryKey(channelId, rootId));
  const isHidden = unconfirmed.isHidden && !unavailable && thread.data !== undefined;
  useRecoverHidden(isHidden, unconfirmed);
  const isNoticeGone = !targetMissing;
  useEffect(() => {
    if (!unavailable && !isNoticeGone) return undefined;
    // What had the focus (the composer, the notice's button) may have gone, and Escape would no
    // longer close the panel. Not at once: a dialog that closes gives the focus back a moment later,
    // to a row that is not there any more.
    const timer = setTimeout(() => {
      const active = document.activeElement;
      if (active === null || active === document.body) {
        panelRef.current?.focus({ preventScroll: true });
      }
    });
    return () => {
      clearTimeout(timer);
    };
  }, [unavailable, isNoticeGone]);
  // The feed's merge, reused: confirmed replies, then this client's unconfirmed ones. The row
  // types only need the fields replies share with channel messages.
  const rows = useMemo(
    () => buildFeedRows(replies ?? NO_REPLIES, pendingSends, currentUserId),
    [replies, pendingSends, currentUserId],
  );
  const follow = useThreadFollow({
    channelId,
    rootId,
    root: thread.data?.root,
    replies: replies ?? NO_REPLIES,
    hasNextPage: thread.hasNextPage,
    rowCount: rows.length,
    lastRowKey: rows.at(-1)?.key,
    currentUserId,
    isSeekingReply: isSeeking,
    // One left on an earlier visit stands under the list, not in it.
    isEditing: editing !== null && !isLeft,
  });

  const isEditing = editing !== null;
  const hasLeftEdit = editing !== null && isLeft && !unavailable;
  const replyActions = useMemo<MessageRowAction[]>(
    () => [
      {
        id: 'edit',
        label: tFeed('editAction'),
        icon: <Pencil className="size-3.5 text-fg-muted" />,
        visible: ({ isOwnMessage }) => isOwnMessage && !isArchived,
        // One edit at a time: another reply's unsaved text is never replaced.
        disabled: isEditing,
        onSelect: ({ message }) => {
          const reply = replies?.find((item) => item.id === message.id);
          if (!reply || getReplyEdit(rootId)) return;
          const decoded = decodeMentions(reply.body, mentionDirectory.nameOf);
          setReplyEdit(rootId, {
            session: nextKeptId(),
            channelId,
            reply,
            ...decoded,
            initialText: decoded.text,
            saving: null,
            error: null,
          });
        },
      },
      {
        id: 'delete',
        label: tFeed('deleteAction'),
        icon: <Trash2 className="size-3.5" />,
        danger: true,
        visible: ({ isOwnMessage }) => (isOwnMessage || canModerate) && !isArchived,
        onSelect: ({ message }) => {
          const reply = replies?.find((item) => item.id === message.id);
          if (reply) setDeleting(reply);
        },
      },
    ],
    [tFeed, isArchived, canModerate, replies, mentionDirectory, isEditing, channelId, rootId],
  );

  const failureText = (row: Extract<ReplyRow, { status: 'failed' }>) =>
    row.failure.code
      ? errorText({
          code: row.failure.code,
          params: row.failure.params,
          message: row.failure.message,
        })
      : tFeed(`failure.${row.failure.reason}`);

  const renderRow = (row: ReplyRow) => {
    if (row.status === 'confirmed') {
      const reply = row.message;
      if (editing?.reply.id === reply.id && !isLeft) {
        return <ReplyEditor key={reply.id} rootId={rootId} edit={editing} isInList />;
      }
      return (
        <MessageRow
          key={reply.id}
          message={reply}
          tabIndex={-1}
          className={cn(
            'focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-inset',
            reply.id === highlightedId && 'bg-brand-subtle',
          )}
          workspaceSlug={workspaceSlug}
          authorName={nameOf(reply.authorId)}
          isOwnMessage={reply.authorId === currentUserId}
          actions={replyActions}
          timeAccessories={
            reply.deletedAt === null && reply.editedAt !== null ? (
              <Typography as="span" size="caption" color="text-muted">
                {tFeed('edited')}
              </Typography>
            ) : null
          }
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
          key={row.key}
          message={message}
          className="visible"
          authorName={ownName}
          isOwnMessage
          timeAccessories={
            <Typography as="span" size="caption" color="text-muted">
              {tFeed('sending')}
            </Typography>
          }
        />
      );
    }
    const captionId = `outgoing-failure-${row.clientMsgId}`;
    return (
      <MessageRow
        key={row.key}
        message={message}
        className="visible"
        authorName={ownName}
        isOwnMessage
        timeAccessories={
          <Typography as="span" size="caption" color="danger" id={captionId}>
            {tFeed('notSent', { reason: failureText(row) })}
          </Typography>
        }
      >
        <FailedSendNotice
          failure={row.failure}
          captionId={captionId}
          disabled={isHidden}
          onRetry={() => {
            // Flips the row to pending synchronously: a double click starts one request.
            if (!retryPendingChannelSend(draftKey, row.clientMsgId)) return;
            send.mutate({ channelId, rootId, clientMsgId: row.clientMsgId, body: row.body });
            composerRef.current?.focus();
          }}
          instead={
            <Typography as="span" size="caption" color="text-muted">
              {tFeed('retryWontHelp')}
            </Typography>
          }
        >
          {/* A send that may have reached the server can only be hidden, as in the feed. */}
          <Button
            type="button"
            variant="subtle"
            size="s"
            aria-describedby={captionId}
            onClick={() => {
              removePendingChannelSend(draftKey, row.clientMsgId);
              if (row.failure.outcomeUnknown) void thread.refetch();
            }}
          >
            {row.failure.outcomeUnknown ? tFeed('hide') : tFeed('dismiss')}
          </Button>
        </FailedSendNotice>
      </MessageRow>
    );
  };

  // Escape closes the panel, unless a field, a menu or a dialog inside it takes the key first.
  const closeOnEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    if (!event.currentTarget.contains(target)) return;
    if (target.closest('textarea, input, [role="dialog"], [role="menu"]')) return;
    closeThread();
  };

  // As in "Task from message": the flag marks project membership, the same people who may create
  // tasks and decisions. A reader of the channel would spend an AI request on drafts the api then
  // refuses.
  const projects = useLoadedProjects(workspaceSlug);
  const project = projects?.find(({ key }) => key === projectKey);
  const isProjectMember = project?.canCreateChannel === true;
  // Who will see a task or a decision of a private channel.
  const shownTo = isPrivate && projectKey !== null ? (project?.name ?? projectKey) : null;

  const root = thread.data?.root;
  // As "Create task" and "Save as decision" in the feed: not for a deleted message or an archived
  // channel. Nor once the thread is refused. The same for both buttons: they come together.
  const isActionOffered =
    isProjectMember && root?.deletedAt === null && !isArchived && !unavailable;
  // With large text they have a row of their own, and the replies must not move when it is filled or
  // emptied (UL-836). No empty row for those who will never have them.
  const isActionPlaceKept = !isArchived && (projects === undefined || isProjectMember);
  const focusPanel = () => panelRef.current?.focus({ preventScroll: true });

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      aria-label={t('label')}
      onKeyDown={closeOnEscape}
      className={cn(
        'flex min-h-0 flex-col gap-3 bg-surface p-4 outline-none',
        // Narrow screens: the thread replaces the feed; wide: a column beside it.
        'fixed inset-0 z-20 desktop-s:static desktop-s:z-auto desktop-s:w-[400px] desktop-s:shrink-0 desktop-s:border-l desktop-s:border-line',
      )}
    >
      {/* Floats: the actions go below the title when they do not fit beside it (large text), at the
          full width, and "Close" keeps the corner. It comes first, or it would go below them. */}
      <header className="-mb-2 flow-root shrink-0">
        <Button
          type="button"
          variant="subtle"
          size="icon"
          className="float-right mb-2 ml-2 max-desktop-s:size-11"
          aria-label={t('close')}
          onClick={() => {
            closeThread();
          }}
        >
          <X className="size-4" aria-hidden />
        </Button>
        <Typography
          as="h2"
          size="h4"
          className="float-left mb-2 flex min-h-10 items-center max-desktop-s:min-h-11"
        >
          {t('title')}
        </Typography>
        {/* Tells the windows too: their text was taken from the thread. */}
        <Conceal
          isConcealed={isHidden}
          className="float-right mb-2 flex max-w-full flex-wrap items-center justify-end gap-2"
        >
          {projectKey !== null ? (
            <SaveThreadDecision
              workspaceSlug={workspaceSlug}
              projectKey={projectKey}
              root={root}
              shownTo={shownTo}
              isOffered={isActionOffered && !isHidden}
              isPlaceKept={isActionPlaceKept}
              isRefused={unavailable}
              onClosed={focusPanel}
            />
          ) : null}
          {suggestTasksIn !== null ? (
            <SuggestTasks
              workspaceSlug={workspaceSlug}
              channelId={channelId}
              rootId={rootId}
              projectKey={suggestTasksIn}
              shownTo={shownTo}
              isRefused={unavailable}
              isOffered={isActionOffered && !isHidden && isAiOffered}
              isPlaceKept={isActionPlaceKept}
              onCreated={(task) => {
                void appendTaskToMessage(queryClient, channelId, rootId, task);
              }}
              onClosed={focusPanel}
            />
          ) : null}
        </Conceal>
      </header>
      <Conceal
        isConcealed={isHidden}
        className={cn(
          'relative flex flex-1 flex-col justify-end',
          hasLeftEdit ? 'min-h-12' : 'min-h-0',
        )}
      >
        <div
          ref={follow.scrollerRef}
          // At its end a wheel must not go on to the page and take the panel out of view.
          className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
          role="log"
        >
          {/* Its own box, so that a reply that gets taller is noticed (`useThreadFollow`). */}
          <div ref={follow.contentRef} className="flex shrink-0 flex-col gap-1">
            {thread.isPending && !unavailable ? (
              <div className="flex justify-center py-6" role="status" aria-label={t('loading')}>
                <Spinner />
              </div>
            ) : unavailable || (thread.isError && !thread.data) ? (
              <div className="flex flex-col items-start gap-2 py-4">
                <Typography color="text-secondary">
                  {unavailable ? t('notFound') : t('loadFailed')}
                </Typography>
                {unavailable ? null : (
                  <Button
                    type="button"
                    variant="secondary"
                    size="s"
                    onClick={() => void thread.refetch()}
                  >
                    {tCommon('retry')}
                  </Button>
                )}
              </div>
            ) : root ? (
              <MentionsProvider value={mentionDirectory}>
                <MessageRow
                  message={root}
                  workspaceSlug={workspaceSlug}
                  authorName={nameOf(root.authorId)}
                  isOwnMessage={root.authorId === currentUserId}
                />
                <Typography
                  as="p"
                  size="caption"
                  color="text-muted"
                  className="border-b border-line px-3 pb-2"
                >
                  {t('replyCount', { count: root.thread?.replyCount ?? 0 })}
                </Typography>
                {rows.map(renderRow)}
                {thread.hasNextPage ? (
                  <Button
                    type="button"
                    variant="subtle"
                    size="s"
                    // Room for the "new replies" button and its error, whether they show or not.
                    className="mb-20 self-center"
                    loading={thread.isFetchingNextPage}
                    onClick={() => {
                      follow.stayInPlace();
                      void thread.fetchNextPage();
                    }}
                  >
                    {t('loadMore')}
                  </Button>
                ) : null}
              </MentionsProvider>
            ) : null}
          </div>
        </div>
        <MissingReplyNotice
          missing={targetMissing}
          held={follow.isPressed}
          onDismiss={dismissMissing}
        />
        {follow.newCount > 0 ? (
          // Over the list, not in it: it must not move a row as it comes and goes.
          <div className="absolute bottom-3 left-1/2 flex w-max max-w-full -translate-x-1/2 flex-col items-center gap-1">
            {follow.endLoad === 'failed' ? (
              <Typography
                as="p"
                role="alert"
                size="caption"
                color="text-secondary"
                className="rounded-md bg-surface px-2 py-1 shadow-md"
              >
                {t('loadFailed')}
              </Typography>
            ) : null}
            <Button
              ref={follow.endButtonRef}
              type="button"
              size="s"
              className="shadow-md"
              loading={follow.endLoad === 'loading'}
              onClick={follow.goToEnd}
              onKeyDown={(event) => {
                // After a failure the focus is here again: a held key would read without a pause.
                if (event.key === 'Enter' && event.repeat) event.preventDefault();
              }}
            >
              <ArrowDown className="size-4" aria-hidden />
              {t('newReplies', { count: follow.newCount })}
            </Button>
          </div>
        ) : null}
        {isHidden ? (
          <UnconfirmedNotice
            unconfirmed={unconfirmed}
            loading={t('loading')}
            failed={t('loadFailed')}
            // A wide composer says it itself, and to a screen reader at any width.
            waits={!isArchived ? tComposer('sendWaitsForPage') : undefined}
            waitsClassName="desktop-s:hidden"
            className="bg-surface"
            onFocusLost={focusPanel}
          />
        ) : null}
      </Conceal>
      {/* Always there, or a live region that appears filled may stay unread. */}
      <p role="status" aria-label={tFeed('sendStatus')} className="sr-only">
        {waitStatus}
      </p>
      <p role="status" className="sr-only">
        {isHidden
          ? t(unconfirmed.isFailed && !unconfirmed.isReading ? 'loadFailed' : 'loading')
          : null}
      </p>
      {hasLeftEdit ? (
        // Also while the thread is loading or could not be loaded: the text needs nothing of it.
        <div className="flex min-h-0 flex-col border-t border-line pt-2">
          <ReplyEditor key={editing.session} rootId={rootId} edit={editing} />
        </div>
      ) : null}
      {root && !unavailable ? (
        <MessageComposer
          channelId={channelId}
          channelName=""
          isArchived={isArchived}
          inputRef={composerRef}
          draftKey={draftKey}
          placeholder={t('placeholder')}
          isWaiting={isHidden}
          mentionSource={mentionSource}
          onSubmitMessage={(clientMsgId, body) => {
            send.mutate({ channelId, rootId, clientMsgId, body });
            follow.followOwnSend();
          }}
        />
      ) : null}
      <ReplyDeleteDialog
        channelId={channelId}
        rootId={rootId}
        reply={deleting}
        foreignAuthorName={
          deleting && deleting.authorId !== currentUserId ? nameOf(deleting.authorId) : undefined
        }
        isWaiting={isHidden}
        onClose={() => {
          setDeleting(null);
        }}
      />
    </aside>
  );
}

/** Why a linked reply is not highlighted, over the list so that its arrival moves no row. */
function MissingReplyNotice({
  missing,
  held,
  onDismiss,
}: {
  missing: boolean;
  /** Something under it is being pressed: it waits, or it would take the click. */
  held: boolean;
  onDismiss: () => void;
}) {
  const tFeed = useTranslations('chat.feed');
  const [shown, setShown] = useState(false);
  if (shown !== missing && !(missing && held)) setShown(missing);
  return (
    // Always there: a live region that appears already filled is not reliably announced.
    <div role="status">
      {shown && missing ? (
        <div className="absolute top-3 right-3 left-3 z-10 flex items-start gap-2 rounded-button border border-line bg-surface px-3 py-2 shadow-md">
          <Typography size="caption" color="text-secondary" className="min-w-0 flex-1">
            {tFeed('linkNotFound')}
          </Typography>
          <Button type="button" size="s" variant="subtle" className="shrink-0" onClick={onDismiss}>
            {tFeed('linkNotFoundDismiss')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Brings the reply a link names into view (UL-841): reads the thread's pages forward until it is
 * loaded, scrolls to it once and returns its id for the highlight, and whether it is still on the
 * way there. A failed page stops the search. The keyboard focus moves to the reply only from the
 * panel itself, never away from where the user has put it.
 *
 * A reply that is not there is reported as missing only after a read asked since the link was opened
 * has reached the end of the thread: `threadSeq` has no gaps and a deleted reply keeps its place, so
 * there is none. A cached thread is read once more for that. The verdict stays with its link,
 * whatever is read later, until the reply does come or the thread is refused.
 */
function useReplyTarget({
  channelId,
  rootId,
  thread: {
    data,
    hasNextPage,
    fetchStatus,
    isFetching,
    isFetchNextPageError,
    fetchNextPage,
    refetch,
  },
  targetId,
  panelRef,
}: {
  channelId: string;
  rootId: string;
  thread: ReturnType<typeof useThread>;
  targetId: string | null;
  panelRef: RefObject<HTMLElement | null>;
}): {
  shownId: string | null;
  isSeeking: boolean;
  missing: boolean;
  dismissMissing: () => void;
} {
  const [shownId, setShownId] = useState<string | null>(null);
  const found = data?.replies.some((reply) => reply.id === targetId) ?? false;
  const pending = targetId !== null && shownId !== targetId;
  const { reads, isAnswered } = useReadSince(channelId, rootId, targetId);
  const isAbsent = targetId !== null && data != null && !found && !hasNextPage;
  const [verdict, setVerdict] = useState({ targetId, missing: false, dismissed: false });
  let current =
    verdict.targetId === targetId ? verdict : { targetId, missing: false, dismissed: false };
  const missing = data != null && !found && (current.missing || (isAbsent && isAnswered));
  if (missing !== current.missing) current = { ...current, missing };
  if (current !== verdict) setVerdict(current);

  const askedForRef = useRef<typeof reads | null>(null);
  useEffect(() => {
    // Once for a link: a read that fails says nothing, and starts no loop.
    if (!isAbsent || isAnswered || fetchStatus !== 'idle' || askedForRef.current === reads) return;
    askedForRef.current = reads;
    void refetch();
  }, [isAbsent, isAnswered, fetchStatus, reads, refetch]);

  useEffect(() => {
    if (!pending || found || !hasNextPage || isFetching || isFetchNextPageError) return;
    void fetchNextPage();
    // `data`: on a fast answer the start and the end of a read reach React in one render, where
    // nothing but the new page tells that another one may be needed.
  }, [pending, found, data, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);

  // The same link pressed again leads to its reply again, or says again that it is not there. While
  // the thread is being read for it, a press asks for nothing.
  const presses = useRepeatedLink(() => pending && !missing && fetchStatus !== 'idle');
  const [seenPresses, setSeenPresses] = useState(presses);
  if (seenPresses !== presses) {
    setSeenPresses(presses);
    setShownId(null);
    setVerdict((previous) => ({ ...previous, dismissed: false }));
  }

  // The effects above do not repeat a read that failed: a press does, once.
  const repeatedRef = useRef(presses);
  useEffect(() => {
    if (repeatedRef.current === presses) return;
    repeatedRef.current = presses;
    if (targetId === null || found || missing) return;
    if (!hasNextPage) void refetch();
    else if (isFetchNextPageError) void fetchNextPage();
  }, [
    presses,
    targetId,
    found,
    missing,
    hasNextPage,
    isFetchNextPageError,
    refetch,
    fetchNextPage,
  ]);

  useEffect(() => {
    if (!pending || !found) return undefined;
    const frame = requestAnimationFrame(() => {
      const panel = panelRef.current;
      // The row, or the editor in its place.
      const row = panel?.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`);
      if (!row) return;
      setShownId(targetId);
      row.scrollIntoView({ block: 'center' });
      if (document.activeElement === panel) {
        (row.querySelector('textarea') ?? row).focus({ preventScroll: true });
      }
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [pending, found, targetId, panelRef]);

  return {
    shownId: shownId === targetId ? shownId : null,
    // Not for ever: the reply may not be in the thread, or a page may not come.
    isSeeking: pending && (found || (hasNextPage && !isFetchNextPageError)),
    missing: missing && !current.dismissed,
    dismissMissing: () => {
      setVerdict((previous) => ({ ...previous, dismissed: true }));
    },
  };
}

interface ReplyEditorProps {
  rootId: string;
  edit: ReplyEdit;
  /** In the place of its reply, so that a link to it finds the editor. */
  isInList?: boolean;
}

/** Inline editor of one reply: saves on the version read, keeps the text on any error. */
function ReplyEditor({ rootId, edit, isInList = false }: ReplyEditorProps) {
  const t = useTranslations('chat.editor');
  const tCommon = useTranslations('common.actions');
  const errorText = useApiErrorText();
  const save = useSaveReplyEdit(rootId);
  const { reply, text } = edit;
  const empty = text.trim() === '';
  const overLimit = bodyOf(edit).length > MESSAGE_BODY_MAX_LENGTH;
  const conflict = getApiErrorCode(edit.error)?.code === 'message.version_conflict';
  const error = overLimit
    ? t('tooLong', { max: MESSAGE_BODY_MAX_LENGTH })
    : edit.error !== null
      ? conflict
        ? t('versionConflict')
        : errorText(edit.error, 'server.internal')
      : undefined;
  const cancel = () => {
    setReplyEdit(rootId, null);
  };

  return (
    <div
      data-message-id={isInList ? reply.id : undefined}
      // `visible`: the text stays in view while the thread around it is hidden (UL-1120).
      className={cn('visible flex flex-col gap-2 px-3 py-2', !isInList && leftEditClass)}
    >
      <div className={cn('flex flex-col gap-2', !isInList && leftEditFieldsClass)}>
        <Textarea
          value={text}
          aria-label={t('label')}
          onChange={(event) => {
            const current = getReplyEdit(rootId);
            if (current?.session !== edit.session) return;
            const next = event.target.value;
            // A mention that was deleted is forgotten: the same name typed by hand is text.
            const picks = keepPresentPicks(next, current.picks);
            setReplyEdit(rootId, { ...current, text: next, picks });
          }}
        />
        {error ? <Alert palette="danger" title={error} /> : null}
      </div>
      <div className="flex shrink-0 justify-end gap-2">
        <Button type="button" variant="subtle" size="s" onClick={cancel}>
          {tCommon('cancel')}
        </Button>
        <Button
          type="button"
          size="s"
          disabled={empty || overLimit}
          loading={edit.saving !== null}
          onClick={save}
        >
          {t('save')}
        </Button>
      </div>
    </div>
  );
}

interface ReplyDeleteDialogProps {
  channelId: string;
  rootId: string;
  reply: ThreadReplyResponse | null;
  foreignAuthorName?: string;
  /** The thread is not confirmed since a reconnect (UL-1120): nothing is deleted. */
  isWaiting: boolean;
  onClose: () => void;
}

/** Confirms deleting a reply, with the texts of the feed's delete dialog. */
function ReplyDeleteDialog({
  channelId,
  rootId,
  reply,
  foreignAuthorName,
  isWaiting,
  onClose,
}: ReplyDeleteDialogProps) {
  const t = useTranslations('chat.feed.deleteDialog');
  const tCommon = useTranslations('common.actions');
  const tComposer = useTranslations('chat.composer');
  const errorText = useApiErrorText();
  const remove = useDeleteReply();
  const isShown = reply !== null;
  const { reset } = remove;
  // Closed by a refusal of the thread: what came of this deletion is not told in the next dialog.
  useEffect(() => {
    if (!isShown) reset();
  }, [isShown, reset]);

  const close = () => {
    if (remove.isPending) return;
    onClose();
  };

  return (
    <Modal
      isShown={isShown}
      onClose={close}
      title={foreignAuthorName === undefined ? t('title') : t('othersTitle')}
      primaryAction={{
        label: remove.isPending ? t('pending') : t('confirm'),
        palette: 'danger',
        disabled: remove.isPending || isWaiting,
        onClick: () => {
          if (!reply || remove.isPending) return;
          remove.mutate(
            { channelId, rootId, replyId: reply.id },
            {
              onSuccess: onClose,
            },
          );
        },
      }}
      secondaryAction={{ label: tCommon('cancel'), disabled: remove.isPending, onClick: close }}
    >
      <div className="flex flex-col gap-3" aria-busy={remove.isPending}>
        <Typography as="p">
          {foreignAuthorName === undefined
            ? t('description')
            : t('othersDescription', { author: foreignAuthorName })}
        </Typography>
        {remove.isError ? (
          <Alert
            palette="danger"
            title={getApiErrorCode(remove.error) ? errorText(remove.error) : t('failed')}
          />
        ) : null}
        <WaitingNote isShown={isWaiting}>{tComposer('sendWaitsForPage')}</WaitingNote>
      </div>
    </Modal>
  );
}
