'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Archive, Hash, Lock, Mail } from 'lucide-react';
import { groupConversationTitle, useChannel } from '@/entities/channel';
import { useAiOffered, useWorkspace } from '@/entities/workspace';
import { useDraftsOfRefusedChannel } from '@/features/create-task-from-message';
import { FileDropZone } from '@/features/upload-files';
import { PinnedMessages } from '@/features/pin-message';
import { ScreenShareStage, VoiceParticipants, VoiceRoomControls } from '@/features/voice-room';
import { hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { CallSummary } from './call-summary';
import { CatchUpButton } from './catch-up-button';
import { ChannelActionsMenu } from './channel-actions-menu';
import { ChannelLeaveDialog } from './channel-leave-dialog';
import { ChannelMembers } from './channel-members';
import { ChannelMessages } from './channel-messages';
import { ChannelSettingsDialog } from './channel-settings-dialog';
import { useChannelRefused } from '../model/channel-access';
import type { JumpRequest } from '../model/feed-target';
import { useKeptTextsOf } from '../model/kept-texts';
import { messagesQueryKey } from '../model/messages';
import { closeThread, useOpenThread } from '../model/thread';
import { useThreadLink } from '../model/thread-link';
import { useUnconfirmed } from '../model/unconfirmed';
import { MessageComposer, type MentionSource } from './message-composer';
import { MutedChannelMark, NotificationLevelMenu } from './notification-level-menu';
import { ScheduledMessagesPanel } from './scheduled-messages-panel';
import { TypingIndicator } from './typing-indicator';
import { ThreadPanel } from './thread-panel';
import type { DialogOpener } from './use-external-open';

interface ChannelViewProps {
  workspaceSlug: string;
  channelId: string;
  /** A message to scroll to once it is loaded (`?message=`, UL-250). */
  targetMessageId?: string;
  /** A message to open the channel on, highlighted (`?aroundSeq=`, UL-366). */
  jumpToSeq?: string | null;
  /** Whether the deployment offers the AI assistant (`AI_PANEL_ENABLED`). */
  aiAssistant?: boolean;
}

const columnClass = 'mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center gap-4 p-8';
const chatColumnClass =
  'mx-auto flex h-full w-full min-w-0 max-w-3xl flex-1 flex-col gap-2 px-4 py-2 phone-short:gap-1 phone-short:py-1 desktop-s:gap-3 desktop-s:px-8 desktop-s:py-4';
// The narrow header has these actions in its `⋯` menu (UL-853). Members, Settings and Leave channel
// are in that menu at every width (UL-1081).
const inMenuClass = 'max-desktop-s:hidden';
// On a narrow screen the header's buttons are items of the title row itself, so that the call
// controls can take a row of their own under it.
const actionsClass =
  'ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2 max-desktop-s:contents';
// Idle: Join sits in the title row. `data-voice-row` (a call, its error, a summary draft): a
// full-width row under it.
const voiceClass =
  'contents max-desktop-s:flex max-desktop-s:items-start max-desktop-s:gap-2 max-desktop-s:has-[[data-voice-row]]:order-last max-desktop-s:has-[[data-voice-row]]:basis-full max-desktop-s:has-[[data-voice-row]]:justify-between';

/**
 * Channel page (UL-178/UL-180/UL-183/UL-192): the channel header, its newest messages, the
 * Markdown composer and the settings button for managers. The api answers 404 both for a missing
 * channel and for one the caller may not read — the page shows a single "not found or no access"
 * state, so it does not leak which of the two it was. Other failures offer a retry.
 */
export function ChannelView({
  workspaceSlug,
  channelId,
  targetMessageId,
  jumpToSeq = null,
  aiAssistant = false,
}: ChannelViewProps) {
  const t = useTranslations('channel.view');
  const tCommon = useTranslations('common.actions');
  const tComposer = useTranslations('chat.composer');
  const channel = useChannel(workspaceSlug, channelId);
  const denied = channel.isError && hasApiStatus(channel.error, 404);
  const forbidden = channel.isError && hasApiStatus(channel.error, 403);
  // Read before a reconnect and not confirmed since: the page stays, with what was typed there, and
  // the old name, description and messages are not shown (UL-1120).
  const { isHidden, isFailed } = useUnconfirmed(workspaceSlug, channelId);
  const isFeedHidden = useUnconfirmed(
    workspaceSlug,
    channelId,
    messagesQueryKey(channelId),
  ).isHidden;
  useKeptTextsOf(workspaceSlug, channelId, denied);
  const messagesRefused = useChannelRefused(channelId);
  useDraftsOfRefusedChannel(channelId, denied || forbidden || messagesRefused);
  const workspace = useWorkspace(workspaceSlug);
  const isAiOffered = useAiOffered(workspaceSlug);
  // Counts this user's submits, so the feed follows to the optimistic row they just created.
  const [sendCount, setSendCount] = useState(0);
  // The feed returns focus here after Retry or Hide/Delete of a failed row.
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  // The composer's file queue: files dropped anywhere on the feed or composer join it (UL-271).
  const addFilesRef = useRef<((files: Iterable<File>) => void) | null>(null);
  // The `⋯` menu opens the dialogs that are mounted next to their own buttons (UL-853).
  const catchUpRef = useRef<DialogOpener | null>(null);
  const membersRef = useRef<DialogOpener | null>(null);
  const settingsRef = useRef<DialogOpener | null>(null);
  const leaveRef = useRef<DialogOpener | null>(null);
  const openRootId = useOpenThread(channelId);
  // Before the effect below: on leaving the channel it stops following the open thread first, so
  // closing the thread does not touch the next page's address.
  const threadLink = useThreadLink(channelId);
  // A thread belongs to its channel: leaving the channel closes it (UL-243), so coming back
  // later does not reopen a thread from long ago.
  useEffect(
    () => () => {
      closeThread();
    },
    [channelId],
  );
  // A pin chosen in the "Pinned" panel (UL-248): the feed goes to that message. The counter
  // makes choosing the same pin twice a new request.
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);

  if (channel.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('loading')}>
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-20 w-full" />
      </main>
    );
  }

  // A failed read in the background keeps the page: replacing it would drop the chosen files.
  // A refusal closes it at once.
  if (channel.isError && (channel.data === undefined || denied || forbidden)) {
    return (
      <main className={columnClass}>
        <Typography as="h1" size="h3">
          {denied ? t('notFound.title') : t('loadFailed.title')}
        </Typography>
        <Typography color="text-secondary">
          {denied ? t('notFound.hint') : t('loadFailed.hint')}
        </Typography>
        {denied ? (
          <Link
            href={routes.workspace(workspaceSlug)}
            className="w-fit text-brand-text hover:underline"
          >
            {t('notFound.back')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={channel.isFetching}
            onClick={() => void channel.refetch()}
          >
            {tCommon('retry')}
          </Button>
        )}
      </main>
    );
  }

  const isPrivate = channel.data.type === 'PRIVATE';
  const isDirectMessage = channel.data.type === 'DM';
  const isGroup = channel.data.type === 'GROUP';
  const peer = channel.data.directMessagePeer;
  const isConversation = isDirectMessage || isGroup;
  const Icon = isConversation ? Mail : isPrivate ? Lock : Hash;
  let title = channel.data.name;
  if (isDirectMessage) {
    title = peer?.name ?? t('directMessage');
  } else if (isGroup) {
    title = groupConversationTitle(channel.data.groupParticipants, t('groupConversation'));
  }
  const shownTitle = isHidden ? '' : title;
  const channelDisplayName = isConversation ? title : `# ${title}`;
  const isArchived = channel.data.archivedAt !== null;
  const isProjectChannel = isPrivate || channel.data.type === 'PUBLIC';
  const canOpenSettings = channel.data.canManageChannel && !isArchived;
  // Who may delete others' replies: the same rule as in the feed (UL-478, ADR-0002 §7).
  const canModerate = isConversation
    ? workspace.data?.role === 'OWNER' || workspace.data?.role === 'ADMIN'
    : channel.data.canManageChannel;
  const pinnedMessages = (
    <PinnedMessages
      key={`pins-${channelId}`}
      workspaceSlug={workspaceSlug}
      channelId={channelId}
      canChange={!isArchived}
      onJump={(messageId) => {
        setJumpRequest((previous) => ({
          channelId,
          messageId,
          nonce: (previous?.nonce ?? 0) + 1,
        }));
      }}
    />
  );

  // A DM or group offers its active participants; a project channel loads its roster (UL-253).
  const mentionSource: MentionSource = isConversation
    ? {
        kind: 'people',
        people: (isHidden
          ? []
          : isDirectMessage
            ? peer
              ? [peer]
              : []
            : (channel.data.groupParticipants ?? [])
        )
          .filter((person) => person.active)
          .map(({ userId, name }) => ({ userId, name })),
        offerHere: isGroup,
      }
    : { kind: 'channel', workspaceSlug };

  return (
    <div className="flex h-full min-h-0">
      <main className={chatColumnClass}>
        <header className="flex shrink-0 flex-col gap-1">
          {/* From `desktop-s` up the title has no basis of its own: a long name takes a second line
              instead of pushing the buttons down. A column too narrow for both (a thread open, a
              call) still moves the whole group under the title (UL-1081). The row aligns at the top,
              so that a call's caption under the buttons does not move the title. */}
          <div className="flex flex-wrap items-center gap-2 desktop-s:items-start">
            <Icon
              className={cn(
                'size-6 shrink-0 text-fg-muted desktop-s:mt-2',
                isHidden && 'invisible',
              )}
              aria-hidden
            />
            <div className="contents max-desktop-s:flex max-desktop-s:min-w-24 max-desktop-s:flex-1 max-desktop-s:items-center max-desktop-s:gap-1">
              {/* Name and description are free text: a long word must wrap, not widen the page. */}
              <Typography
                as="h1"
                size="h3"
                tabIndex={-1}
                // Two narrow lines are as high as the buttons beside them (44 px): a name that
                // wraps when the muted mark appears moves nothing.
                // A wide screen cuts a long name to two lines too: the title gives way to the buttons.
                title={isHidden ? undefined : title}
                // The padding, taken back by the margin, keeps the marks of capitals like U+0419 and
                // U+0401 inside the clipped box.
                className="wrap-anywhere desktop-s:mt-px desktop-s:line-clamp-2 desktop-s:min-w-32 desktop-s:flex-1 desktop-s:pt-0.5 max-desktop-s:-mt-0.5 max-desktop-s:pt-0.5 max-desktop-s:line-clamp-2 max-desktop-s:min-w-0 max-desktop-s:text-h5 max-desktop-s:leading-5.5"
              >
                {/* Hidden in its place, so that no button moves. */}
                <span className={cn(isHidden && 'invisible')}>{title}</span>
                {isHidden ? (
                  <span className="sr-only">{t(isFailed ? 'loadFailed.title' : 'loading')}</span>
                ) : null}
              </Typography>
              {isProjectChannel ? (
                <MutedChannelMark key={`muted-${channelId}`} channelId={channelId} />
              ) : null}
              {/* The chip would push a button to a second row; here the icon says it. */}
              {isArchived ? (
                <span
                  role="img"
                  aria-label={t('archived')}
                  className={cn('shrink-0 desktop-s:hidden', isHidden && 'invisible')}
                >
                  <Archive className="size-4 text-fg-muted" aria-hidden />
                </span>
              ) : null}
            </div>
            {/* One group, so that no button wraps away from the others (UL-1081). */}
            <div className={actionsClass}>
              {isProjectChannel ? (
                <>
                  {aiAssistant && isAiOffered ? (
                    <CatchUpButton
                      workspaceSlug={workspaceSlug}
                      channelId={channelId}
                      openRef={catchUpRef}
                      className={inMenuClass}
                    />
                  ) : aiAssistant ? (
                    // Its place, so that no button moves when the switch is read again (UL-836).
                    <span
                      data-slot="catch-up-slot"
                      aria-hidden
                      className={cn('size-9 shrink-0 desktop-s:size-10', inMenuClass)}
                    />
                  ) : null}
                  <div className={voiceClass}>
                    <VoiceRoomControls
                      workspaceSlug={workspaceSlug}
                      channelId={channelId}
                      disabled={isArchived}
                    />
                    {/* Keyed: an open form never follows to another channel; its text is kept there. */}
                    <CallSummary
                      key={`call-${channelId}`}
                      channelId={channelId}
                      disabled={isArchived}
                      isWaiting={isFeedHidden}
                      onSend={() => {
                        setSendCount((count) => count + 1);
                      }}
                    />
                  </div>
                </>
              ) : null}
              {pinnedMessages}
              {isProjectChannel ? (
                <>
                  <ChannelMembers
                    key={`members-${channelId}`}
                    workspaceSlug={workspaceSlug}
                    channelId={channelId}
                    canManagePublicChannel={
                      channel.data.type === 'PUBLIC' && channel.data.canManageChannel && !isArchived
                    }
                    openRef={membersRef}
                  />
                  <NotificationLevelMenu
                    key={`level-${channelId}`}
                    channelId={channelId}
                    channelName={shownTitle}
                    triggerClassName={inMenuClass}
                  />
                </>
              ) : null}
              {isPrivate || isGroup ? (
                <ChannelLeaveDialog
                  key={`leave-${channelId}`}
                  workspaceSlug={workspaceSlug}
                  channelId={channelId}
                  kind={isGroup ? 'group' : 'channel'}
                  openRef={leaveRef}
                  withTrigger={isGroup}
                  triggerClassName={inMenuClass}
                />
              ) : null}
              {canOpenSettings ? (
                <ChannelSettingsDialog
                  workspaceSlug={workspaceSlug}
                  channelId={channelId}
                  initialValues={{
                    name: channel.data.name,
                    description: channel.data.description,
                  }}
                  isWaiting={isHidden}
                  openRef={settingsRef}
                />
              ) : null}
              {/* Last in the row, so nothing that loads later moves it. */}
              {isDirectMessage ? null : (
                <ChannelActionsMenu
                  key={`actions-${channelId}`}
                  channelId={channelId}
                  channelName={shownTitle}
                  withNotificationLevel={isProjectChannel}
                  catchUpRef={
                    isProjectChannel && aiAssistant && isAiOffered ? catchUpRef : undefined
                  }
                  membersRef={isProjectChannel ? membersRef : undefined}
                  settingsRef={canOpenSettings && !isHidden ? settingsRef : undefined}
                  leave={
                    isPrivate || isGroup
                      ? { openRef: leaveRef, kind: isGroup ? 'group' : 'channel' }
                      : undefined
                  }
                />
              )}
            </div>
          </div>
          {/* The chip is here and not beside the buttons: a channel archived while it is open
              must not move them (UL-836). One line, and the chip no taller than it (`-my-1`), so
              that the feed below stays too. */}
          <div className="flex items-center gap-2 max-desktop-s:hidden">
            <Typography
              size="caption"
              color="text-secondary"
              className="min-w-0 truncate"
              title={t('inWorkspace', { workspace: workspace.data?.name ?? workspaceSlug })}
            >
              {t('inWorkspace', { workspace: workspace.data?.name ?? workspaceSlug })}
            </Typography>
            {isArchived ? (
              <span
                className={cn(
                  '-my-1 inline-flex shrink-0 items-center gap-1 rounded-full border border-line bg-sunken px-2 py-0.5 text-caption text-fg-muted',
                  isHidden && 'invisible',
                )}
              >
                <Archive className="size-3.5" aria-hidden />
                {t('archived')}
              </span>
            ) : null}
          </div>
          {channel.data.description ? (
            <Typography
              as="p"
              size="caption"
              color="text-secondary"
              className={cn(
                'wrap-anywhere line-clamp-2 max-desktop-s:line-clamp-1',
                isHidden && 'invisible',
              )}
            >
              {channel.data.description}
            </Typography>
          ) : null}
        </header>
        <VoiceParticipants channelId={channelId} />
        <ScreenShareStage channelId={channelId} />
        <FileDropZone
          className="flex min-h-0 flex-1 flex-col gap-2 phone-short:gap-1 desktop-s:gap-3"
          disabled={isArchived || (isDirectMessage && peer?.active !== true)}
          onFiles={(files) => {
            addFilesRef.current?.(files);
          }}
        >
          <ChannelMessages
            workspaceSlug={workspaceSlug}
            channelId={channelId}
            targetMessageId={targetMessageId}
            channelProjectKey={channel.data.projectKey}
            jumpToSeq={jumpToSeq}
            channelType={channel.data.type}
            sendCount={sendCount}
            hasComposer={!isArchived && !(isDirectMessage && peer?.active !== true)}
            isArchived={isArchived}
            canManageChannel={channel.data.canManageChannel}
            isConversation={isDirectMessage || isGroup}
            jumpRequest={jumpRequest}
            onFocusComposer={() => {
              const input = composerInputRef.current;
              if (!input || input.disabled) return false;
              input.focus();
              return document.activeElement === input;
            }}
          />
          <TypingIndicator workspaceSlug={workspaceSlug} channelId={channelId} />
          {isDirectMessage && peer?.active !== true ? (
            <Typography color="text-secondary" role="status">
              {t('directMessageUnavailable')}
            </Typography>
          ) : (
            <>
              <ScheduledMessagesPanel
                workspaceSlug={workspaceSlug}
                channelId={channelId}
                isWaiting={isFeedHidden}
              />
              <MessageComposer
                channelId={channelId}
                channelName={channelDisplayName}
                isArchived={isArchived}
                isWaiting={isFeedHidden}
                placeholder={isHidden ? tComposer('sendWaitsForPage') : undefined}
                inputRef={composerInputRef}
                addFilesRef={addFilesRef}
                mentionSource={mentionSource}
                onSend={() => {
                  setSendCount((count) => count + 1);
                }}
              />
            </>
          )}
        </FileDropZone>
      </main>
      {openRootId !== null ? (
        <ThreadPanel
          key={openRootId}
          workspaceSlug={workspaceSlug}
          channelId={channelId}
          rootId={openRootId}
          isArchived={isArchived}
          canModerate={canModerate}
          targetReplyId={threadLink?.rootId === openRootId ? threadLink.replyId : null}
          mentionSource={mentionSource}
          projectKey={channel.data.projectKey}
          suggestTasksIn={aiAssistant ? channel.data.projectKey : null}
          isPrivate={isPrivate}
        />
      ) : null}
    </div>
  );
}
