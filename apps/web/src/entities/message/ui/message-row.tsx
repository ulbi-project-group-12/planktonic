import type { ReactNode } from 'react';
import { memo, useMemo, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { CornerUpRight, MoreHorizontal } from 'lucide-react';
import Link from 'next/link';
import type { MessageResponse } from '@app/contracts';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { MessageAttachments } from './message-attachments';
import { PullRequestCard } from './pull-request-card';
import { TaskMentionLink } from '@/entities/task/@x/message';
import { MessageReactions } from './message-reactions';
import { MessageTasks } from './message-tasks';
import { MessageThreadLine } from './message-thread-line';
import {
  Avatar,
  Button,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
  GithubMark,
  Markdown,
  type TaskMentions,
  Typography,
  useIsConcealed,
} from '@/shared/ui';

type MessageRowMessage = Pick<MessageResponse, 'id' | 'body' | 'createdAt'> & {
  seq?: string;
  deletedAt?: MessageResponse['deletedAt'];
  deletedByModerator?: MessageResponse['deletedByModerator'];
  /** Plaques of the tasks created from this message (UL-284); only the history carries them. */
  tasks?: MessageResponse['tasks'];
  /** Files sent with the message (UL-263). */
  attachments?: MessageResponse['attachments'];
  /** The thread under this message (UL-242), when it has replies. */
  thread?: MessageResponse['thread'];
  /** The original's snapshot of a forwarded copy (UL-200); the row's body is then the note. */
  forwarded?: MessageResponse['forwarded'];
  /** Reaction chips (UL-246); only the history and the reaction routes carry them. */
  reactions?: MessageResponse['reactions'];
  /** The live pull request of a GitHub message (UL-332): the row shows its card, not the body. */
  pullRequest?: MessageResponse['pullRequest'];
  /** Such a message also where `pullRequest` is absent (UL-1137): signed GitHub all the same. */
  isPullRequest?: MessageResponse['isPullRequest'];
};

interface MessageActionContext {
  message: MessageRowMessage;
  isOwnMessage: boolean;
  permissions: Readonly<Record<string, unknown>>;
}

interface MessageRowAction {
  id: string;
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  visible?: boolean | ((context: MessageActionContext) => boolean);
  onSelect: (context: MessageActionContext) => void;
}

interface MessageRowProps {
  message: MessageRowMessage;
  authorName: string;
  /** Workspace of the feed: the plaque links key on it. Required for the plaques to show. */
  workspaceSlug?: string;
  /**
   * Key of the project the channel belongs to, `null` for a DM or a group: with `workspaceSlug`
   * it turns this project's task keys in the text into links to the task card (UL-290).
   */
  projectKey?: string | null;
  authorAvatarUrl?: string;
  isOwnMessage?: boolean;
  permissions?: Readonly<Record<string, unknown>>;
  actions?: readonly MessageRowAction[];
  /**
   * A click on a reaction chip (UL-246). Keyed by the message id so one stable callback serves
   * every memoized row. Without it the chips are read-only.
   */
  onToggleReaction?: (messageId: string, emoji: string, on: boolean) => void;
  /** The chips' trailing "add" button, keyed by the message id like `onToggleReaction`. */
  onAddReaction?: (messageId: string) => void;
  timeAccessories?: ReactNode;
  children?: ReactNode;
  className?: string;
  tabIndex?: number;
  /**
   * Opens the thread under this message (UL-244). With it, a message that has replies shows its
   * thread line. Pass a stable function: the row is memoized.
   */
  onOpenThread?: (messageId: string) => void;
  /** Names for the thread line's avatars; a stable map, for the same reason. */
  authorNames?: ReadonlyMap<string, string>;
}

function actionIsVisible(action: MessageRowAction, context: MessageActionContext): boolean {
  if (typeof action.visible === 'function') return action.visible(context);
  return action.visible ?? true;
}

// Memoized: a channel feed re-renders on every outgoing-send change (submit, cancel, confirm,
// failure), and React commits those updates together with the composer's state. Without the
// bailout every confirmed row re-parses its Markdown in that commit, so on a slow machine the
// composer button visually stayed in "sending" long after Cancel had cleared the store (UL-193).
// Confirmed rows receive stable props (cached message object, name string, boolean), so they
// skip the pass; pending/failed rows get fresh props and re-render as before.
const MessageRow = memo(function MessageRow({
  message,
  authorName,
  workspaceSlug,
  projectKey = null,
  authorAvatarUrl,
  isOwnMessage = false,
  permissions = {},
  actions = [],
  onToggleReaction,
  onAddReaction,
  timeAccessories,
  children,
  className,
  tabIndex,
  onOpenThread,
  authorNames,
}: MessageRowProps) {
  const t = useTranslations('chat.feed');
  const tPullRequest = useTranslations('chat.pullRequest');
  const format = useFormatter();
  const isDeleted = message.deletedAt != null;
  // The menu is over the page: it closes when the feed around the row is concealed (UL-1120).
  const isConcealed = useIsConcealed();
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  if (isConcealed && isMenuOpen) setIsMenuOpen(false);
  const taskMentions = useMemo<TaskMentions | undefined>(
    () =>
      workspaceSlug !== undefined && projectKey !== null
        ? {
            projectKey,
            taskHref: (taskKey) => routes.task(workspaceSlug, projectKey, taskKey),
            // The title and current status next to the key (UL-291), one request per screen.
            render: ({ taskKey, href, children }) => (
              <TaskMentionLink
                workspaceSlug={workspaceSlug}
                projectKey={projectKey}
                taskKey={taskKey}
                href={href}
              >
                {children}
              </TaskMentionLink>
            ),
          }
        : undefined,
    [workspaceSlug, projectKey],
  );
  const actionContext: MessageActionContext = { message, isOwnMessage, permissions };
  const visibleActions = isDeleted
    ? []
    : actions.filter((action) => actionIsVisible(action, actionContext));
  // The stored author of such a message is a stand-in (UL-330): the person is never shown.
  const isPullRequest = message.isPullRequest === true || message.pullRequest !== undefined;
  const shownName = isPullRequest ? tPullRequest('sender') : authorName;

  return (
    <article
      tabIndex={tabIndex}
      data-message-id={message.id}
      {...(message.seq !== undefined ? { 'data-message-seq': message.seq } : {})}
      className={cn(
        'group relative flex gap-3 rounded-button px-3 py-2 hover:bg-sunken focus-within:bg-sunken',
        className,
      )}
    >
      {isPullRequest ? (
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-sunken text-fg-primary">
          <GithubMark className="size-5" />
        </span>
      ) : (
        <Avatar name={authorName} src={authorAvatarUrl} size="m" className="mt-0.5" />
      )}
      <div className={cn('min-w-0 flex-1', visibleActions.length > 0 && 'pr-9')}>
        <div className="flex flex-wrap items-baseline gap-x-2">
          <Typography size="body-s" weight="700" className="wrap-anywhere">
            {shownName}
          </Typography>
          <Typography as="span" size="caption" color="text-muted">
            <time dateTime={message.createdAt}>
              {format.dateTime(new Date(message.createdAt), 'dateTime')}
            </time>
          </Typography>
          {timeAccessories}
        </div>
        {isDeleted ? (
          <Typography as="p" size="body-s" color="text-muted" className="mt-0.5 italic">
            {/* A removal by someone other than the author is labelled as such for everyone (UL-478). */}
            {t(message.deletedByModerator ? 'deletedByAdmin' : 'deleted')}
          </Typography>
        ) : message.pullRequest !== undefined ? (
          <PullRequestCard pullRequest={message.pullRequest} className="mt-1" />
        ) : (
          <>
            {/* Plain-text line breaks (Shift+Enter) are soft breaks in Markdown; `softBreaks` shows
                them as line breaks in paragraphs and list items alike. A forwarded copy without a
                note has an empty body: only the card below shows. */}
            {message.body !== '' || !message.forwarded ? (
              <Markdown
                content={message.body}
                softBreaks
                mentions
                taskMentions={taskMentions}
                className="mt-0.5 wrap-anywhere"
              />
            ) : null}
            {message.forwarded ? (
              <div
                className="mt-1 flex flex-col gap-0.5 border-l-2 border-line pl-3"
                data-testid="forwarded-message"
              >
                <div className="flex flex-wrap items-center gap-x-2 text-caption text-fg-muted">
                  <CornerUpRight className="size-3.5" aria-hidden />
                  <span>{t('forwarded')}</span>
                  <time dateTime={message.forwarded.createdAt}>
                    {format.dateTime(new Date(message.forwarded.createdAt), 'dateTime')}
                  </time>
                  {workspaceSlug !== undefined ? (
                    /* An ordinary channel page: it answers "not found" to anyone who cannot read
                       the source channel, so the link opens only for its readers (UL-200). */
                    <Link
                      href={routes.channel(workspaceSlug, message.forwarded.channelId, {
                        message: message.forwarded.messageId,
                      })}
                      className="text-brand-text hover:underline"
                    >
                      {t('forwardedOpen')}
                    </Link>
                  ) : null}
                </div>
                <Markdown
                  content={message.forwarded.body}
                  softBreaks
                  mentions
                  className="wrap-anywhere"
                />
              </div>
            ) : null}
          </>
        )}
        {!isDeleted && message.attachments !== undefined && message.attachments.length > 0 ? (
          <MessageAttachments attachments={message.attachments} />
        ) : null}
        {message.tasks !== undefined && workspaceSlug !== undefined ? (
          <MessageTasks workspaceSlug={workspaceSlug} tasks={message.tasks} />
        ) : null}
        {message.reactions !== undefined && !isDeleted ? (
          <MessageReactions
            reactions={message.reactions}
            onToggle={
              onToggleReaction
                ? (emoji, on) => {
                    onToggleReaction(message.id, emoji, on);
                  }
                : undefined
            }
            onAdd={
              onAddReaction
                ? () => {
                    onAddReaction(message.id);
                  }
                : undefined
            }
          />
        ) : null}
        {message.thread !== undefined && onOpenThread !== undefined ? (
          <MessageThreadLine
            thread={message.thread}
            authorNames={authorNames}
            onOpen={() => {
              onOpenThread(message.id);
            }}
          />
        ) : null}
        {children ? <div className="mt-1 flex flex-col gap-1">{children}</div> : null}
      </div>
      {visibleActions.length > 0 ? (
        <div className="pointer-events-none absolute top-1 right-2 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100 max-desktop-s:pointer-events-auto max-desktop-s:opacity-100">
          <Dropdown open={isMenuOpen} onOpenChange={setIsMenuOpen}>
            <DropdownTrigger>
              <Button
                type="button"
                variant="secondary"
                size="icon"
                className="size-7 bg-surface shadow-sm desktop-s:size-8"
                aria-label={t('messageActions')}
              >
                <MoreHorizontal className="size-4" aria-hidden />
              </Button>
            </DropdownTrigger>
            <DropdownContent align="end">
              {visibleActions.map((action) => (
                <DropdownItem
                  key={action.id}
                  danger={action.danger}
                  disabled={action.disabled}
                  onSelect={() => {
                    action.onSelect(actionContext);
                  }}
                >
                  {action.icon}
                  {action.label}
                </DropdownItem>
              ))}
            </DropdownContent>
          </Dropdown>
        </div>
      ) : null}
    </article>
  );
});

export {
  MessageRow,
  type MessageActionContext,
  type MessageRowAction,
  type MessageRowMessage,
  type MessageRowProps,
};
