'use client';

import { useTranslations } from 'next-intl';
import { getApiErrorCode, isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Modal, Typography } from '@/shared/ui';
import { useRemoveMember } from '../api/remove-member';

interface RemoveMemberDialogProps {
  workspaceSlug: string;
  member: { userId: string; name: string };
  isShown: boolean;
  /** `removed`: the person is out, by this window or already. */
  onClose: (removed: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}

/** Confirms the removal of a member whose account is blocked from the workspace (UL-1106). */
export function RemoveMemberDialog({
  workspaceSlug,
  member,
  isShown,
  onClose,
  onCloseAutoFocus,
}: RemoveMemberDialogProps) {
  const t = useTranslations('members.roster');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const remove = useRemoveMember(workspaceSlug);

  const close = () => {
    if (remove.isPending) return;
    remove.reset();
    onClose(false);
  };

  const submit = () => {
    if (remove.isPending) return;
    remove.mutate(
      { slug: workspaceSlug, userId: member.userId },
      {
        onSuccess: () => {
          onClose(true);
        },
        onError: (error) => {
          // Removed already (a repeat, or another administrator): done, not failed.
          if (getApiErrorCode(error)?.code !== 'workspace.member_not_found') return;
          remove.reset();
          onClose(true);
        },
      },
    );
  };

  return (
    <Modal
      isShown={isShown}
      onClose={close}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('removeDialog.title')}
      size="s"
      primaryAction={{
        label: t('remove'),
        palette: 'danger',
        disabled: remove.isPending,
        onClick: submit,
      }}
      secondaryAction={{
        label: tCommon('actions.cancel'),
        disabled: remove.isPending,
        onClick: close,
      }}
    >
      {/* The room for a failure is kept, so it moves no button of the window (UL-836). */}
      <div className="flex min-h-56 flex-col gap-3" aria-busy={remove.isPending}>
        <Typography as="p" className="wrap-anywhere">
          {t('removeDialog.body', { name: member.name })}
        </Typography>
        {remove.isError ? (
          <Alert
            palette="danger"
            title={t('removeDialog.failed')}
            description={
              isApiError(remove.error) ? errorText(remove.error) : tCommon('errors.network')
            }
          />
        ) : null}
      </div>
    </Modal>
  );
}
