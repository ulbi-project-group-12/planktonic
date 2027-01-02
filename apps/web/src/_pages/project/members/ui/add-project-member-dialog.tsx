'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  useAddProjectMember,
  useProjectMemberCandidates,
  useProjectMembersToManage,
} from '@/entities/project';
import {
  getProjectGetByKeyQueryKey,
  getProjectListMemberCandidatesQueryKey,
  getProjectListMembersQueryKey,
  hasApiStatus,
  isApiError,
  useApiErrorText,
  useUnconfirmed,
} from '@/shared/api';
import {
  Alert,
  Conceal,
  Modal,
  Select,
  Skeleton,
  Typography,
  UnconfirmedNotice,
  WaitingNote,
} from '@/shared/ui';

interface AddProjectMemberDialogProps {
  workspaceSlug: string;
  projectKey: string;
  canManageMembers: boolean;
  isShown: boolean;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Add a workspace member to the project via a searchable Select (UL-573). Candidates load only
 * while the dialog is open. Success closes the dialog; 409 and network failures stay open with
 * the localized reason and the chosen candidate, so an explicit retry resends the same userId.
 * Since a reconnect that no read has followed the list is hidden and nobody is added (UL-1127); the
 * page behind waits for its own reads, so Retry here asks for those too.
 */
export function AddProjectMemberDialog({
  workspaceSlug,
  projectKey,
  canManageMembers,
  isShown,
  onClose,
  onCloseAutoFocus,
}: AddProjectMemberDialogProps) {
  const t = useTranslations('members.project.add');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const selectId = useId();
  const [userId, setUserId] = useState('');
  const candidates = useProjectMemberCandidates(
    workspaceSlug,
    projectKey,
    isShown && canManageMembers,
  );
  const unconfirmed = useUnconfirmed([
    getProjectListMemberCandidatesQueryKey(workspaceSlug, projectKey),
    getProjectGetByKeyQueryKey(workspaceSlug, projectKey),
    getProjectListMembersQueryKey(workspaceSlug, projectKey, { includeBlocked: 'true' }),
  ]);
  const { isHidden } = unconfirmed;
  const bodyRef = useRef<HTMLDivElement>(null);
  const add = useAddProjectMember(workspaceSlug, projectKey);
  const members = useProjectMembersToManage(workspaceSlug, projectKey);
  const selected = candidates.data?.find((candidate) => candidate.userId === userId);

  // Revoked rights: the parent closes the window, and nothing of the attempt is kept.
  if (!canManageMembers && userId !== '') setUserId('');
  const { reset } = add;
  useEffect(() => {
    if (!canManageMembers) reset();
  }, [canManageMembers, reset]);

  // A refreshed list may drop the chosen person (added from another tab): `value` and `selected`
  // below resolve against the current list, so the Select shows empty and never submits a raw id.

  // A lost answer: the re-read roster shows that the person was added. A 409 stays as it is.
  const sentId = add.variables?.data.userId;
  const joined =
    add.isError &&
    !hasApiStatus(add.error, 409) &&
    (members.data?.some((member) => member.userId === sentId) ?? false);
  if (joined && userId !== '') setUserId('');
  useEffect(() => {
    if (!joined) return;
    reset();
    onClose();
  }, [joined, reset, onClose]);

  const close = () => {
    if (add.isPending) return;
    setUserId('');
    add.reset();
    onClose();
  };

  const submit = () => {
    if (!canManageMembers || !selected || add.isPending || isHidden) return;
    add.mutate(
      { slug: workspaceSlug, key: projectKey, data: { userId: selected.userId } },
      { onSuccess: close },
    );
  };

  const failure = add.isError
    ? isApiError(add.error)
      ? errorText(add.error)
      : tCommon('errors.network')
    : undefined;

  return (
    <Modal
      isShown={isShown}
      onClose={close}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('title')}
      size="s"
      primaryAction={{
        label: t('button'),
        disabled: !selected || add.isPending || isHidden,
        onClick: submit,
      }}
      secondaryAction={{
        label: tCommon('actions.cancel'),
        disabled: add.isPending,
        onClick: close,
      }}
    >
      {/* One height for loading, the list and a failure: the buttons stay put (UL-836). */}
      <div ref={bodyRef} tabIndex={-1} className="flex min-h-48 flex-col gap-3 outline-none">
        <Conceal isConcealed={isHidden} className="relative min-h-18">
          {candidates.isPending ? (
            <div className="flex flex-col gap-2" role="status" aria-label={t('loading')}>
              <Skeleton className="h-10 w-full" />
            </div>
          ) : candidates.isError && !(isHidden && candidates.data) ? (
            <Alert
              palette="danger"
              title={t('loadFailed')}
              description={
                isApiError(candidates.error)
                  ? errorText(candidates.error)
                  : tCommon('errors.network')
              }
              action={{
                label: tCommon('actions.retry'),
                onClick: () => void candidates.refetch(),
              }}
            />
          ) : candidates.data.length === 0 ? (
            <Typography as="p" size="body-s" color="text-secondary">
              {t('allAdded')}
            </Typography>
          ) : (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={selectId} className="text-body-s font-medium">
                {t('label')}
              </label>
              <Select
                id={selectId}
                aria-label={selected ? `${t('label')}: ${selected.name}` : t('label')}
                searchable
                options={candidates.data.map((candidate) => ({
                  value: candidate.userId,
                  label: candidate.name,
                }))}
                value={selected ? [selected.userId] : []}
                disabled={add.isPending}
                placeholder={t('placeholder')}
                onValueChange={(value) => {
                  const next = value[0] ?? '';
                  if (next === userId) return;
                  setUserId(next);
                  add.reset();
                }}
              />
            </div>
          )}
          {isHidden ? (
            <UnconfirmedNotice
              unconfirmed={unconfirmed}
              loading={t('loading')}
              failed={t('loadFailed')}
              className="absolute inset-x-0 top-0 max-h-full"
              onFocusLost={() => {
                bodyRef.current?.focus({ preventScroll: true });
              }}
            />
          ) : null}
        </Conceal>
        {failure ? <Alert palette="danger" title={t('failed')} description={failure} /> : null}
        <WaitingNote isShown={isHidden}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
      </div>
    </Modal>
  );
}
