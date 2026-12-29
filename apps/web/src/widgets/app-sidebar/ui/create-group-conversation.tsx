'use client';

import { type DirectMessagePeer, GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS } from '@app/contracts';
import { Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import {
  groupConversationTitle,
  useCreateGroupConversation,
  useGroupConversations,
} from '@/entities/channel';
import { useWorkspaceMembers } from '@/entities/workspace';
import { isApiError, useApiErrorText, useAuthMe } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { Alert, Button, Checkbox, Modal, Spinner, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { earlierGroupId, groupAttempts, isSamePeople } from '../model/group-attempts';

/** Enough names to say which group it is: more would push the action out of sight. */
const MAX_NAMES = 3;
const MAX_NAMES_LENGTH = 40;

function shortNames(participants: readonly DirectMessagePeer[] | undefined): string {
  const names = Array.from(groupConversationTitle(participants?.slice(0, MAX_NAMES), ''));
  const isCut = names.length > MAX_NAMES_LENGTH || (participants?.length ?? 0) > MAX_NAMES;
  const text = names.slice(0, MAX_NAMES_LENGTH).join('').trimEnd();
  return isCut ? `${text}…` : text;
}

/**
 * The «new group conversation» button and its window.
 *
 * Creating again after a lost answer makes no second group (UL-1038): `groupAttempts` keeps the key
 * of the request, and the people that went with it, until it is known what was created. The request
 * outlives the window: closed, it goes on, and a toast or the next opening tells what came of it.
 */
export function CreateGroupConversation({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('channel.groupCreate');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<readonly string[]>([]);
  const me = useAuthMe({ query: { enabled: open } });
  const members = useWorkspaceMembers(workspaceSlug, open);
  const groups = useGroupConversations(workspaceSlug);
  const create = useCreateGroupConversation(workspaceSlug);
  const attempt = groupAttempts.useAttempt(workspaceSlug);
  groupAttempts.useShownForm(workspaceSlug, open);
  const creating = attempt?.sending ?? false;
  const failure = attempt?.failure ?? null;
  const unanswered = attempt?.unanswered ?? [];

  const creatorId = me.data?.id;
  const candidates = creatorId
    ? (members.data ?? []).filter(({ userId }) => userId !== creatorId)
    : [];
  const selectedIds = candidates
    .filter(({ userId }) => selection.includes(userId))
    .map(({ userId }) => userId);
  const peopleFailed = members.isError || me.isError;
  const selectionValid =
    selectedIds.length >= 2 && selectedIds.length <= GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS;
  // A closed window stays for its animation, and a press in it must not make another group.
  const canSubmit = open && !creating && !peopleFailed && selectionValid;
  // A group of other people than the chosen ones may exist. Unknown until the people are read.
  const isEdited =
    candidates.length > 0 && unanswered.some((people) => !isSamePeople(selectedIds, people));

  const show = () => {
    setSelection(groupAttempts.get(workspaceSlug)?.content ?? []);
    setOpen(true);
  };
  const close = () => {
    groupAttempts.close(workspaceSlug);
    setOpen(false);
  };
  const openGroup = (channelId: string) => {
    router.push(routes.channel(workspaceSlug, channelId));
  };

  // Created: the window that shows this request closes, also one opened after it had been sent.
  const wasCreatingRef = useRef(false);
  useEffect(() => {
    const isCreated = wasCreatingRef.current && attempt === undefined;
    wasCreatingRef.current = creating;
    if (isCreated) setOpen(false);
  }, [attempt, creating]);

  const messageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // In a low window the message may be below the edge of the scrolling body.
    if (failure) messageRef.current?.scrollIntoView({ block: 'nearest' });
  }, [failure]);

  const reasonText = (error: unknown) =>
    isApiError(error) ? errorText(error) : tCommon('errors.network');

  async function submit() {
    if (!canSubmit) return;
    const pathname = window.location.pathname;
    const outcome = await groupAttempts.run(
      groupAttempts.press(workspaceSlug),
      selectedIds,
      (clientRequestId) => create.mutateAsync({ userIds: selectedIds, clientRequestId }),
    );
    if (outcome === null) return;
    const openAction = (channelId: string) => ({
      label: t('open'),
      onClick: () => {
        openGroup(channelId);
      },
    });
    if (outcome.status === 'created') {
      const { channelId } = outcome.created;
      // Nobody is taken away from what they have opened since.
      if (outcome.isShown && window.location.pathname === pathname) openGroup(channelId);
      else toast({ title: t('created'), action: openAction(channelId) });
      return;
    }
    if (outcome.isShown) return;
    switch (outcome.status) {
      case 'lost':
        toast({
          palette: 'warning',
          title: t('unclearTitle'),
          description: t('unclearClosed'),
        });
        break;
      case 'keyUsed': {
        const channelId = earlierGroupId(outcome.error);
        toast({
          palette: 'warning',
          title: t(channelId ? 'earlierTitle' : 'leftTitle'),
          description: t(channelId ? 'earlierClosed' : 'leftClosed'),
          action: channelId ? openAction(channelId) : undefined,
        });
        break;
      }
      case 'refused':
        toast({
          palette: 'danger',
          title: t('failed'),
          description: t('failedClosed', { reason: reasonText(outcome.error) }),
        });
    }
  }

  const refusal = failure?.status === 'refused' ? reasonText(failure.error) : undefined;
  const isKeyUsed = failure?.status === 'keyUsed';
  const earlierId = isKeyUsed ? earlierGroupId(failure.error) : null;
  const messageTitle =
    refusal !== undefined
      ? t('failed')
      : unanswered.length > 0
        ? t('unclearTitle')
        : isKeyUsed
          ? t(earlierId ? 'earlierTitle' : 'leftTitle')
          : undefined;

  function keyUsedText() {
    if (earlierId === null) return t('left');
    const group = groups.data?.find(({ channelId }) => channelId === earlierId);
    const names = shortNames(group?.participants);
    return names === '' ? t('earlier') : t('earlierWith', { names });
  }

  return (
    <>
      <Button
        type="button"
        variant="subtle"
        size="icon"
        className="size-8 desktop-s:size-8"
        aria-label={t('button')}
        title={t('button')}
        onClick={show}
      >
        <Plus className="size-4" aria-hidden />
      </Button>
      <Modal
        isShown={open}
        title={t('title')}
        onClose={close}
        primaryAction={{
          // The same label while it waits: another width would move Cancel.
          label: t('create'),
          disabled: !canSubmit,
          onClick: () => {
            void submit();
          },
        }}
        secondaryAction={{ label: tCommon('actions.cancel'), onClick: close }}
      >
        {/* One height for every state, so that neither the people nor a message move the buttons
            (UL-836): a message takes its room from the list, which then scrolls. */}
        <div className="flex h-80 flex-col gap-3" aria-busy={creating}>
          <Typography as="p" className="shrink-0">
            {t('hint', { max: GROUP_CONVERSATION_MAX_OTHER_PARTICIPANTS })}
          </Typography>
          <div className="min-h-24 flex-auto shrink-[9999] overflow-y-auto">
            {peopleFailed ? (
              <Alert palette="danger" title={t('peopleFailed')} />
            ) : members.isPending || me.isPending ? (
              <Spinner size="s" />
            ) : (
              <ul className="flex flex-col gap-3 p-1">
                {candidates.map(({ userId, name }) => (
                  <li key={userId}>
                    <Checkbox
                      label={name}
                      checked={selection.includes(userId)}
                      disabled={creating}
                      onCheckedChange={(checked) => {
                        setSelection((current) =>
                          checked ? [...current, userId] : current.filter((id) => id !== userId),
                        );
                      }}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {creating ? (
            <p role="status" className="flex shrink-0 items-center gap-2">
              <Spinner size="s" aria-hidden />
              {t('creating')}
            </p>
          ) : null}
          {messageTitle === undefined ? null : (
            // The list gives way first. A message too long for the rest scrolls by itself; hence
            // the tab stop.
            <div
              ref={messageRef}
              role="group"
              aria-label={messageTitle}
              tabIndex={0}
              className="min-h-0 shrink overflow-y-auto rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
            >
              {unanswered.length > 0 ? (
                // One place for both texts, as tall as the taller one: a press on a person switches
                // them. The key makes a new region for each lost answer: the same text again would
                // not be read out.
                <div key={unanswered.length} role="alert" className="grid grid-cols-1">
                  {[false, true].map((isForEdited) => (
                    <Alert
                      key={String(isForEdited)}
                      palette={refusal === undefined ? 'warning' : 'danger'}
                      role={null}
                      title={messageTitle}
                      description={[refusal, t(isForEdited ? 'unclearEdited' : 'unclear')]
                        .filter(Boolean)
                        .join(' ')}
                      className={cn(
                        'col-start-1 row-start-1',
                        isForEdited !== isEdited && 'invisible',
                      )}
                    />
                  ))}
                </div>
              ) : refusal !== undefined ? (
                <Alert palette="danger" title={messageTitle} description={refusal} />
              ) : (
                <Alert
                  palette="warning"
                  title={messageTitle}
                  description={keyUsedText()}
                  action={
                    earlierId === null
                      ? undefined
                      : {
                          label: t('open'),
                          onClick: () => {
                            close();
                            openGroup(earlierId);
                          },
                        }
                  }
                />
              )}
            </div>
          )}
        </div>
      </Modal>
    </>
  );
}
