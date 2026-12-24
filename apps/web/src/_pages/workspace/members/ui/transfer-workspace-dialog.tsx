'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';
import { refreshWorkspaceRole } from '@/entities/workspace';
import { needsReauth, ReauthModal } from '@/widgets/confirm-identity';
import {
  getSessionStamp,
  hasApiStatus,
  isApiError,
  useApiErrorText,
  useWorkspaceTransferOwnership,
  type WorkspaceListMembers200Item,
} from '@/shared/api';
import { Alert, Modal, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';

interface TransferWorkspaceDialogProps {
  workspaceSlug: string;
  member: WorkspaceListMembers200Item;
  isShown: boolean;
  onClose: () => void;
}

/**
 * The owner hands the workspace over to `member` (UL-877): says who becomes the owner and that
 * only they can give it back, then asks to confirm the identity when the api wants it (UL-484).
 * It stays open on a refusal and shows why, and lets repeat after a lost answer: the api changes nothing when it is done already.
 */
export function TransferWorkspaceDialog({
  workspaceSlug,
  member,
  isShown,
  onClose,
}: TransferWorkspaceDialogProps) {
  const t = useTranslations('members.transfer');
  const tCommon = useTranslations('common');
  const tModal = useTranslations('ui.modal');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const transfer = useWorkspaceTransferOwnership();
  // The session the api asked to confirm: the repeat must not go out in the next account's one.
  const [reauthSession, setReauthSession] = useState<string>();
  const [failure, setFailure] = useState<{ title: string; text: string; final: boolean }>();
  // Counts the openings: an answer that arrives after the window was closed goes to a toast.
  const openingRef = useRef(0);
  const busyRef = useRef(false);

  const close = () => {
    openingRef.current += 1;
    setReauthSession(undefined);
    setFailure(undefined);
    onClose();
  };

  const submit = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setFailure(undefined);
    const opening = openingRef.current;
    const session = getSessionStamp();
    try {
      await transfer.mutateAsync({ slug: workspaceSlug, userId: member.userId });
      if (session !== getSessionStamp()) return;
      void refreshWorkspaceRole(queryClient, workspaceSlug);
      toast({ palette: 'success', title: t('done', { name: member.name }) });
      if (opening === openingRef.current) close();
    } catch (error) {
      if (session !== getSessionStamp()) return;
      const open = opening === openingRef.current;
      if (needsReauth(error)) {
        if (open) setReauthSession(session);
        return;
      }
      // A refusal says that the roster on screen is stale; without an answer nobody knows.
      void refreshWorkspaceRole(queryClient, workspaceSlug);
      const answered = isApiError(error);
      const next = {
        title: answered ? t('failed') : t('unknown'),
        text: answered ? errorText(error) : t('unknownHint'),
        // The person left, or the workspace is not the viewer's any more: a repeat cannot help.
        final: hasApiStatus(error, 403) || hasApiStatus(error, 404),
      };
      if (open) setFailure(next);
      else toast({ palette: 'danger', title: next.title, description: next.text });
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <Modal
      isShown={isShown}
      onClose={close}
      title={t('title')}
      size="s"
      secondaryAction={{
        label: failure?.final ? tModal('close') : tCommon('actions.cancel'),
        onClick: close,
      }}
      primaryAction={
        failure?.final
          ? undefined
          : {
              label: transfer.isPending ? t('pending') : t('confirm'),
              palette: 'danger',
              onClick: () => {
                void submit();
              },
            }
      }
    >
      {/* A nested dialog: radix portals it and stacks it over this one. */}
      <ReauthModal
        isShown={reauthSession !== undefined}
        onClose={() => {
          setReauthSession(undefined);
        }}
        onConfirmed={() => {
          setReauthSession(undefined);
          if (reauthSession === getSessionStamp()) void submit();
        }}
      />
      <div className="flex flex-col gap-3">
        <Typography as="p" className="wrap-anywhere">
          {t('body', { name: member.name })}
        </Typography>
        <Alert palette="warning" title={t('warning')} />
        {failure ? (
          <Alert palette="danger" title={failure.title} description={failure.text} />
        ) : null}
      </div>
    </Modal>
  );
}
