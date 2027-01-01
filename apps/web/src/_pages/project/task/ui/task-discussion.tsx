'use client';

import Link from 'next/link';
import {
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { notifyManager, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { MESSAGE_BODY_MAX_LENGTH, type TaskThread } from '@app/contracts';
import { MessageRow } from '@/entities/message';
import { dropTaskSources } from '@/entities/task';
import { useWorkspaceMembers } from '@/entities/workspace';
import { isAnswerLost, useApiErrorText, useAuthMe, useUnconfirmed } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import {
  Alert,
  Button,
  Conceal,
  type MentionDirectory,
  MentionsProvider,
  Skeleton,
  Textarea,
  Typography,
  UnconfirmedNotice,
  useIsConcealed,
} from '@/shared/ui';
import {
  splitAtGap,
  taskThreadKey,
  type TaskThreadView,
  useTaskThread,
} from '../model/task-thread';
import { useTaskReply } from '../model/use-task-reply';

/** The task could not be asked whether its thread may still be read: `ask` does it again. */
export interface SourceCheck {
  isBusy: boolean;
  ask: () => void;
}

interface TaskDiscussionProps {
  thread: TaskThread;
  workspaceSlug: string;
  /** Only while the loss of the thread is not confirmed. */
  check?: SourceCheck | null;
}

/**
 * The task and its thread are read by turns after a refusal: the task says whether the thread may be
 * read. When the two do not agree this often in a row, the reader is asked instead.
 */
const MAX_REFUSALS = 2;

/** A button whose text takes more lines where large text leaves it no room. */
const WRAPS = 'h-auto min-h-8 max-w-full whitespace-normal';

/** How far from the end of the list, in pixels, still counts as being there. */
const END_ZONE = 24;

/**
 * The discussion of the task (UL-1023): the thread of its source message, with a field to reply.
 * Editing, reactions, files and the `@` picker are in the channel, where the link leads.
 *
 * The block has one height in every state and takes its place with the card itself, so nothing on
 * the card moves when the thread is read, grows, is refused or a reply fails (UL-836). For a reader
 * without the channel it is one line; access that comes later opens the block only on a press.
 *
 * Since a reconnect that no read of the thread has followed its messages are not in view (UL-1123).
 * They come back at the same place. The reply waits, for the card around too, and stays in view.
 */
export function TaskDiscussion({ thread, workspaceSlug, check = null }: TaskDiscussionProps) {
  const t = useTranslations('task.discussion');
  const tCommon = useTranslations('common.actions');
  const tComposer = useTranslations('chat.composer');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const me = useAuthMe();
  const [isOpen, setIsOpen] = useState(thread.readable);
  /** Where the reply goes. It stays when the task stops naming the thread: so does the text. */
  const [place, setPlace] = useState(thread.readable ? thread : null);
  if (thread.readable && thread !== place) setPlace(thread);
  const [refusals, setRefusals] = useState(0);
  /** How many reads of the task after a refusal are on their way. */
  const [checks, setChecks] = useState(0);
  const [moreAfter, setMoreAfter] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const isAtEndRef = useRef(false);
  /** The focus is on the field, or on the button that opens the block. */
  const hadFocusRef = useRef(false);

  const onShown = useCallback(() => {
    setRefusals(0);
  }, []);
  const onRefused = useCallback(
    (channelId: string) => {
      setRefusals((count) => count + 1);
      setChecks((count) => count + 1);
      // The source message on the card is of the same thread. The task, read again, says what the
      // reader may see now, and nothing of the thread is asked for before that.
      void dropTaskSources(queryClient, [channelId.toLowerCase()]).finally(() => {
        // In the queue by which the query client tells the card: the answer is on it by then.
        notifyManager.schedule(() => {
          setChecks((count) => count - 1);
        });
      });
    },
    [queryClient],
  );
  const onOwnReply = useCallback(() => {
    isAtEndRef.current = true;
  }, []);
  /** The task is asked first: the thread is read only once that says it may be. */
  const taskCheck = thread.readable ? null : check;
  const mayRead = isOpen && thread.readable && checks === 0;
  const target = mayRead && refusals < MAX_REFUSALS ? thread : null;
  const { reader, query } = useTaskThread(target, onShown, onRefused, onOwnReply);
  const view = target ? query.data : null;
  const isCardHidden = useIsConcealed();
  const unconfirmed = useUnconfirmed([
    taskThreadKey(target?.channelId ?? '', target?.rootId ?? ''),
  ]);
  const isHidden = unconfirmed.isHidden && !!view;
  const reply = useTaskReply(place, view, isHidden || isCardHidden);

  const { loaded, after } = useMemo(() => splitAtGap(view?.replies ?? []), [view?.replies]);
  const newCount =
    view && view.openedAtSeq !== null
      ? loaded.slice(view.openedAtSeq).filter(({ authorId }) => authorId !== me.data?.id).length
      : 0;
  // Refused, and offered again by the task. Not after a failed read: that would ask for ever.
  const isUnread =
    target !== null && view === null && query.fetchStatus === 'idle' && !query.isError;
  const isLoading =
    target !== null &&
    (view === undefined ? !query.isError : view === null && (query.isFetching || isUnread));
  const hasField = target !== null || reply.text !== '';

  const focusList = () => {
    listRef.current?.focus({ preventScroll: true });
  };
  const checkAgain = () => {
    setRefusals(0);
    if (taskCheck) taskCheck.ask();
    else void reader?.readAgain();
  };

  useEffect(() => {
    if (isUnread) void reader?.readAgain();
  }, [isUnread, reader]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    // Whoever reads the end stays there as replies come and as the list gives way to a notice.
    if (isAtEndRef.current) list.scrollTop = list.scrollHeight;
    // A thread that has just been read starts with its root.
    if (view) noteEnd(list, isAtEndRef);
    else isAtEndRef.current = false;
  }, [view, reply.error, reply.isForbidden, reply.isTooLong]);

  // The line gives way to the block, and an empty field to a refusal, with the focus on what goes.
  useEffect(() => {
    if (
      !isOpen ||
      !hadFocusRef.current ||
      (hasField && fieldRef.current === document.activeElement)
    ) {
      return;
    }
    hadFocusRef.current = false;
    focusList();
  }, [isOpen, hasField]);

  const title = (
    <Typography as="h2" size="h5">
      {t('title')}
    </Typography>
  );

  if (!isOpen) {
    const isOffered = thread.readable || taskCheck !== null;
    return (
      <section aria-label={t('title')} className="flex flex-col gap-2 wrap-anywhere">
        {title}
        {/* Both in one place: the line does not change its height with the access. */}
        <div className="grid grid-cols-[minmax(0,1fr)] items-center justify-items-start *:[grid-area:1/1]">
          <Typography
            as="p"
            color="text-secondary"
            aria-hidden={isOffered}
            className={cn(isOffered && 'invisible')}
          >
            {t('noAccess')}
          </Typography>
          <Button
            type="button"
            variant="secondary"
            size="s"
            disabled={!isOffered}
            aria-hidden={!isOffered}
            className={cn(WRAPS, !isOffered && 'invisible')}
            onClick={() => {
              hadFocusRef.current = true;
              setIsOpen(true);
              taskCheck?.ask();
            }}
          >
            {t('show')}
          </Button>
        </div>
      </section>
    );
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // keyCode 229: Safari reports the Enter that confirms an IME candidate after compositionend.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal Safari gives here
    const isComposing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (event.key !== 'Enter' || event.shiftKey || isComposing) return;
    event.preventDefault();
    reply.submit();
  };

  const notice = reply.isForbidden ? (
    <Alert
      palette="warning"
      role="status"
      title={t('cannotReply')}
      action={{
        label: t('checkAgain'),
        busy: query.isFetching,
        onClick: () => {
          fieldRef.current?.focus();
          checkAgain();
        },
      }}
    />
  ) : reply.isTooLong ? (
    <Alert palette="warning" role="status" title={t('tooLong', { max: MESSAGE_BODY_MAX_LENGTH })} />
  ) : reply.error !== null ? (
    <Alert
      palette="danger"
      title={isAnswerLost(reply.error) ? t('lostTitle') : t('failed')}
      description={isAnswerLost(reply.error) ? t('lost') : errorText(reply.error)}
      closable
      onClose={() => {
        fieldRef.current?.focus();
        reply.dismissError();
      }}
    />
  ) : null;

  return (
    <section aria-label={t('title')} className="flex flex-col gap-2 wrap-anywhere">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        {title}
        {target && view !== null && !isHidden ? (
          <Link
            href={routes.channel(workspaceSlug, target.channelId, { thread: target.rootId })}
            className="text-brand-text hover:underline"
          >
            {t('openInChannel')}
          </Link>
        ) : (
          <span aria-hidden className="invisible">
            {t('openInChannel')}
          </span>
        )}
      </div>
      <div className="flex h-104 flex-col gap-2 rounded-xl border border-line p-2">
        <Conceal isConcealed={isHidden} className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={listRef}
            role="group"
            aria-label={t('messages')}
            // Scrolls by keyboard, and takes the focus of what goes away inside it.
            tabIndex={0}
            onScroll={(event) => {
              noteEnd(event.currentTarget, isAtEndRef);
            }}
            className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto rounded-button outline-none focus-visible:ring-2 focus-visible:ring-brand-ring focus-visible:ring-inset"
          >
            {view ? (
              <Replies view={view} workspaceSlug={workspaceSlug} replies={loaded} withRoot />
            ) : isLoading ? (
              <div role="status" aria-label={t('loading')} className="flex flex-col gap-3 p-3">
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : (
              <div className="flex flex-col items-start gap-2 p-3">
                <Typography as="p" color="text-secondary">
                  {view === undefined || taskCheck ? t('loadFailed') : t('noAccess')}
                </Typography>
                {mayRead || taskCheck ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="s"
                    className={WRAPS}
                    loading={taskCheck?.isBusy}
                    onClick={() => {
                      focusList();
                      checkAgain();
                    }}
                  >
                    {view === undefined ? tCommon('retry') : t('checkAgain')}
                  </Button>
                ) : null}
              </div>
            )}
            {view && loaded.length === 0 && !view.hasMore ? (
              <Typography as="p" size="caption" color="text-muted" className="px-3 pb-2">
                {t('empty')}
              </Typography>
            ) : null}
            {view?.hasMore ? (
              <div className="flex flex-col items-center gap-1 py-1">
                {query.isError ? (
                  <Typography as="p" role="alert" size="caption" color="text-secondary">
                    {t('loadFailed')}
                  </Typography>
                ) : null}
                <Button
                  type="button"
                  variant="subtle"
                  size="s"
                  className={WRAPS}
                  loading={query.isFetching && moreAfter === loaded.length}
                  onClick={() => {
                    // The new replies start here: the list stays where it is.
                    isAtEndRef.current = false;
                    focusList();
                    setMoreAfter(loaded.length);
                    void reader?.readMore();
                  }}
                >
                  {t('showMore')}
                </Button>
              </div>
            ) : null}
            {view && after.length > 0 ? (
              <Replies view={view} workspaceSlug={workspaceSlug} replies={after} />
            ) : null}
          </div>
          {isHidden && !isCardHidden ? (
            <UnconfirmedNotice
              unconfirmed={unconfirmed}
              loading={t('loading')}
              failed={t('loadFailed')}
              waits={tComposer('sendWaitsForPage')}
              className="absolute inset-x-0 top-0 max-h-full"
              onFocusLost={focusList}
            />
          ) : null}
        </Conceal>
        {notice ? <div className="max-h-1/2 shrink-0 overflow-y-auto">{notice}</div> : null}
        {hasField ? (
          <div className="visible flex shrink-0 flex-col gap-2">
            <Textarea
              ref={fieldRef}
              value={reply.text}
              aria-label={t('label')}
              placeholder={t('placeholder')}
              // Not `disabled`: the field keeps the focus.
              readOnly={reply.isSending}
              className="h-16 min-h-16 resize-none"
              onChange={(event) => {
                reply.setText(event.target.value);
              }}
              onKeyDown={onKeyDown}
              onFocus={() => {
                hadFocusRef.current = true;
              }}
              onBlur={() => {
                hadFocusRef.current = false;
              }}
            />
            <Button
              type="button"
              size="s"
              className="self-end"
              disabled={!reply.canSend}
              loading={reply.isSending}
              onClick={() => {
                fieldRef.current?.focus();
                reply.submit();
              }}
            >
              {t('send')}
            </Button>
          </div>
        ) : null}
      </div>
      {/* Always there: a live region that appears already filled is not reliably announced. */}
      <p role="status" className="sr-only">
        {isHidden
          ? `${t(unconfirmed.isFailed && !unconfirmed.isReading ? 'loadFailed' : 'loading')} ${tComposer('sendWaitsForPage')}`
          : newCount > 0
            ? t('newReplies', { count: newCount })
            : null}
      </p>
    </section>
  );
}

function noteEnd(list: HTMLElement, isAtEndRef: { current: boolean }): void {
  isAtEndRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < END_ZONE;
}

interface RepliesProps {
  view: TaskThreadView;
  workspaceSlug: string;
  replies: TaskThreadView['replies'];
  withRoot?: boolean;
}

/** The rows, read-only. Memoized: typing a reply must not draw them again. */
const Replies = memo(function Replies({
  view: { root },
  workspaceSlug,
  replies,
  withRoot = false,
}: RepliesProps) {
  const tFeed = useTranslations('chat.feed');
  const me = useAuthMe();
  const members = useWorkspaceMembers(workspaceSlug);
  const currentUserId = me.data?.id;
  const names = useMemo(
    () => new Map((members.data ?? []).map(({ userId, name }) => [userId.toLowerCase(), name])),
    [members.data],
  );
  const directory = useMemo<MentionDirectory>(
    () => ({ currentUserId, nameOf: (userId) => names.get(userId.toLowerCase()) }),
    [names, currentUserId],
  );

  return (
    <MentionsProvider value={directory}>
      {(withRoot ? [root, ...replies] : replies).map((message) => (
        <MessageRow
          key={message.id}
          message={message}
          authorName={directory.nameOf(message.authorId) ?? tFeed('unknownAuthor')}
          className={cn(message === root && 'border-b border-line')}
          timeAccessories={
            message.deletedAt === null && message.editedAt !== null ? (
              <Typography as="span" size="caption" color="text-muted">
                {tFeed('edited')}
              </Typography>
            ) : null
          }
        />
      ))}
    </MentionsProvider>
  );
});
