'use client';

import { MoreHorizontal } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';
import {
  useChangeProjectMemberRole,
  useLeaveProject,
  useProject,
  useProjectMembersToManage,
  useRemoveProjectMember,
} from '@/entities/project';
import {
  getApiErrorCode,
  getProjectGetByKeyQueryKey,
  getProjectListMembersQueryKey,
  hasApiStatus,
  isApiError,
  useApiErrorText,
  useAuthMe,
  useUnconfirmed,
  type ProjectListMembers200Item,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import {
  Alert,
  Avatar,
  Badge,
  Button,
  Chip,
  Conceal,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
  Modal,
  Separator,
  Skeleton,
  Table,
  Typography,
  UnconfirmedNotice,
  WaitingNote,
  type TableColumn,
} from '@/shared/ui';
import { AddProjectMemberDialog } from './add-project-member-dialog';
import { ProjectMemberRoleSelect } from './project-member-role-select';

type MemberRow = ProjectListMembers200Item;

interface ProjectMembersSectionProps {
  workspaceSlug: string;
  projectKey: string;
}

function errorDescription(
  error: unknown,
  networkText: string,
  errorText: (error: unknown) => string,
): string {
  return isApiError(error) ? errorText(error) : networkText;
}

/**
 * Project members screen (UL-573): roster table, add dialog, role menu, remove and leave
 * confirmations. Visibility of every control follows only the server capability flags
 * (`canManageMembers`, `canLeaveProject`); `useAuthMe` merely avoids offering Remove on one's
 * own row (own departure goes through the page's Leave button). A member with a blocked account,
 * whom the api lists only to managers, has a mark and can only be removed (UL-1106).
 *
 * Since a reconnect that no read of the project and its members has followed they keep their place
 * and are not in view (UL-1127). An open window stays, and waits.
 */
export function ProjectMembersSection({ workspaceSlug, projectKey }: ProjectMembersSectionProps) {
  const t = useTranslations('members.project');
  const tRoles = useTranslations('members');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const project = useProject(workspaceSlug, projectKey);
  const members = useProjectMembersToManage(workspaceSlug, projectKey);
  const unconfirmed = useUnconfirmed([
    getProjectGetByKeyQueryKey(workspaceSlug, projectKey),
    // As `useProjectMembersToManage` asks for them.
    getProjectListMembersQueryKey(workspaceSlug, projectKey, { includeBlocked: 'true' }),
  ]);
  const { isHidden } = unconfirmed;
  const me = useAuthMe();
  const changeRole = useChangeProjectMemberRole(workspaceSlug, projectKey);
  const removeMember = useRemoveProjectMember(workspaceSlug, projectKey);
  const [leaveOpen, setLeaveOpen] = useState(false);
  // Refetches answer 404 to the one who left while the redirect is still under way.
  const [hasLeft, setHasLeft] = useState(false);
  const leave = useLeaveProject(workspaceSlug, projectKey, {
    onLeft: () => {
      setHasLeft(true);
      setLeaveOpen(false);
    },
  });
  const [addOpen, setAddOpen] = useState(false);
  const [roleError, setRoleError] = useState<string>();
  // The member stays set while the window closes, so its name does not blank out mid-animation.
  const [removal, setRemoval] = useState<{ member: MemberRow; isShown: boolean }>();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const leaveButtonRef = useRef<HTMLButtonElement>(null);
  const rowMenuMapRef = useRef(new Map<string, HTMLButtonElement>());
  // Set before the dialog closes: a removed row may vanish after close's focus step (slow refetch).
  const removedCloseRef = useRef(false);

  // Refused data leaves the cache (`keepRefusedDataOut`), so after leaving there is nothing to
  // show, and nothing failed: wait for the redirect.
  const isLeaving = hasLeft && (project.data === undefined || members.data === undefined);
  if (project.isPending || members.isPending || isLeaving) {
    return (
      <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
        <Link
          href={routes.project(workspaceSlug, projectKey)}
          className="w-fit text-brand-text hover:underline"
        >
          {t('backToProject')}
        </Link>
        <div className="flex flex-col gap-3" role="status" aria-label={t('loading')}>
          <Skeleton className="h-8 w-56" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      </main>
    );
  }

  const noAccess =
    !hasLeft &&
    (hasApiStatus(project.error, 403) ||
      hasApiStatus(project.error, 404) ||
      hasApiStatus(members.error, 403) ||
      hasApiStatus(members.error, 404));

  if (noAccess || project.data === undefined || members.data === undefined) {
    return (
      <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
        <Link
          href={routes.project(workspaceSlug, projectKey)}
          className="w-fit text-brand-text hover:underline"
        >
          {t('backToProject')}
        </Link>
        {noAccess ? (
          <Alert palette="warning" title={t('noAccess')} description={t('noAccessHint')} />
        ) : (
          <Alert
            palette="danger"
            title={t('loadFailed')}
            description={tCommon('errors.connection')}
            action={{
              label: tCommon('actions.retry'),
              onClick: () => {
                if (project.isError) void project.refetch();
                if (members.isError) void members.refetch();
              },
            }}
          />
        )}
      </main>
    );
  }

  const canManage = project.data.canManageMembers;
  const canLeave = project.data.canLeaveProject;

  // A window closes when a refetch takes its permission away.
  if (!canManage && addOpen) setAddOpen(false);
  if (!canManage && removal?.isShown) setRemoval({ ...removal, isShown: false });
  if (!canLeave && leaveOpen) setLeaveOpen(false);

  const selectRole = (member: MemberRow, role: 'ADMIN' | 'MEMBER') => {
    if (changeRole.isPending) return;
    setRoleError(undefined);
    changeRole.mutate(
      { slug: workspaceSlug, key: projectKey, userId: member.userId, data: { role } },
      {
        onError: (error) => {
          setRoleError(errorDescription(error, tCommon('errors.network'), errorText));
        },
      },
    );
  };

  // A lost answer: the re-read roster shows that the removal took place.
  if (
    removal?.isShown &&
    removeMember.isError &&
    !members.data.some((member) => member.userId === removal.member.userId)
  ) {
    setRemoval({ ...removal, isShown: false });
  }

  const closeLeave = () => {
    if (leave.isPending) return;
    setLeaveOpen(false);
    leave.reset();
  };

  const closeRemoval = () => {
    if (removeMember.isPending) return;
    setRemoval((current) => (current ? { ...current, isShown: false } : current));
  };

  const columns: TableColumn<MemberRow>[] = [
    {
      id: 'member',
      header: t('columnMember'),
      accessor: (member) => member.name,
      cell: (member) => (
        <div className="flex items-center gap-3">
          <Avatar
            name={member.name}
            src={member.avatarUrl ?? undefined}
            size="ml"
            shape="squircle"
          />
          <span className="flex min-w-0 flex-col items-start">
            <span className="max-w-full truncate font-medium">{member.name}</span>
            {member.blocked ? (
              <Chip palette="danger" className="h-5 px-1.5">
                {tRoles('blocked')}
              </Chip>
            ) : null}
          </span>
        </div>
      ),
    },
    {
      id: 'role',
      header: t('columnRole'),
      width: 132,
      accessor: (member) => member.role,
      cell: (member) =>
        canManage && !member.blocked ? (
          <ProjectMemberRoleSelect
            memberName={member.name}
            role={member.role}
            disabled={changeRole.isPending}
            onSelect={(role) => {
              selectRole(member, role);
            }}
          />
        ) : (
          <Chip fill="neutral">{tRoles(`roles.${member.role}`)}</Chip>
        ),
    },
    ...(canManage
      ? [
          {
            id: 'actions',
            header: t('columnActions'),
            width: 96,
            align: 'right' as const,
            cell: (member: MemberRow) =>
              me.data?.id === member.userId ? null : (
                <Dropdown>
                  <DropdownTrigger>
                    <button
                      ref={(element) => {
                        if (element) rowMenuMapRef.current.set(member.userId, element);
                        else rowMenuMapRef.current.delete(member.userId);
                      }}
                      type="button"
                      aria-label={t('memberActions', { name: member.name })}
                      className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-fg-muted transition-colors hover:bg-sunken hover:text-fg-primary focus-visible:ring-3 focus-visible:ring-brand-ring focus-visible:outline-none"
                    >
                      <MoreHorizontal className="size-4" />
                    </button>
                  </DropdownTrigger>
                  <DropdownContent align="end">
                    <DropdownItem
                      danger
                      onSelect={() => {
                        removedCloseRef.current = false;
                        removeMember.reset();
                        setRoleError(undefined);
                        setRemoval({ member, isShown: true });
                      }}
                    >
                      {t('remove')}
                    </DropdownItem>
                  </DropdownContent>
                </Dropdown>
              ),
          },
        ]
      : []),
  ];

  /** To what opened the window, or the heading when it is gone. Hidden, neither takes the focus. */
  const focusAfterWindow = (opener: HTMLElement | null | undefined) => {
    if (isHidden) retryRef.current?.focus();
    else if (opener?.isConnected) opener.focus();
    else headingRef.current?.focus();
  };

  return (
    <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
      <Link
        href={routes.project(workspaceSlug, projectKey)}
        className="w-fit text-brand-text hover:underline"
      >
        {t('backToProject')}
      </Link>

      {/* Always there: a live region that appears already filled is not reliably announced. */}
      <p role="status" className="sr-only">
        {isHidden
          ? t(unconfirmed.isFailed && !unconfirmed.isReading ? 'loadFailed' : 'loading')
          : null}
      </p>
      <Conceal isConcealed={isHidden} className="relative flex flex-col gap-6">
        {isHidden ? (
          // Over what is hidden, so nothing moves, and in view however far the page is scrolled.
          <div className="pointer-events-none absolute inset-0 z-10">
            <div className="pointer-events-auto sticky top-2 flex max-h-[50dvh] flex-col rounded-xl border border-line bg-surface p-2">
              <UnconfirmedNotice
                unconfirmed={unconfirmed}
                loading={t('loading')}
                failed={t('loadFailed')}
                className="min-h-0"
                retryRef={retryRef}
                onFocusLost={() => {
                  headingRef.current?.focus({ preventScroll: true });
                }}
              />
            </div>
          </div>
        ) : null}
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Typography as="h1" size="h3" ref={headingRef} tabIndex={-1} className="outline-none">
                {t('title')}
              </Typography>
              <Badge count={members.data.length} variant="muted" />
            </div>
            {canManage ? (
              <Button
                ref={addButtonRef}
                type="button"
                className="w-fit"
                onClick={() => {
                  setAddOpen(true);
                }}
              >
                {t('add.button')}
              </Button>
            ) : null}
          </div>
          <Typography as="p" size="body-s" color="text-secondary">
            {t('subtitle')}
          </Typography>
          {/* Always here: a refused role change must not move the rows under a finger (UL-836). */}
          <p role="alert" className="min-h-15 desktop-s:min-h-10 text-body-s leading-5 text-danger">
            {roleError ? `${t('changeRoleFailed')}. ${roleError}` : null}
          </p>
        </div>

        <Table
          data={members.data}
          columns={columns}
          rowKey={(member) => member.userId}
          caption={t('caption')}
          empty={
            <div className="px-3 py-8 text-center text-body-s text-fg-muted">{t('empty')}</div>
          }
        />

        {canLeave ? (
          <>
            <Separator />
            <div>
              <Button
                ref={leaveButtonRef}
                type="button"
                variant="secondary"
                palette="danger"
                className="w-fit"
                onClick={() => {
                  leave.reset();
                  setLeaveOpen(true);
                }}
              >
                {t('leave.button')}
              </Button>
            </div>
          </>
        ) : null}
      </Conceal>

      <AddProjectMemberDialog
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        canManageMembers={canManage}
        isShown={addOpen}
        onClose={() => {
          setAddOpen(false);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusAfterWindow(addButtonRef.current);
        }}
      />

      {removal ? (
        <Modal
          isShown={removal.isShown}
          onClose={closeRemoval}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            focusAfterWindow(
              removedCloseRef.current
                ? undefined
                : rowMenuMapRef.current.get(removal.member.userId),
            );
          }}
          title={t('removeDialog.title')}
          size="s"
          primaryAction={{
            label: t('remove'),
            palette: 'danger',
            disabled: removeMember.isPending || isHidden,
            onClick: () => {
              if (!canManage || removeMember.isPending) return;
              removeMember.mutate(
                { slug: workspaceSlug, key: projectKey, userId: removal.member.userId },
                {
                  onSuccess: () => {
                    removedCloseRef.current = true;
                    setRemoval((current) => (current ? { ...current, isShown: false } : current));
                  },
                  onError: (error) => {
                    // Removed already (a repeat, or another administrator): done, not failed.
                    if (getApiErrorCode(error)?.code !== 'project.member_not_found') return;
                    removedCloseRef.current = true;
                    setRemoval((current) => (current ? { ...current, isShown: false } : current));
                  },
                },
              );
            },
          }}
          secondaryAction={{
            label: tCommon('actions.cancel'),
            disabled: removeMember.isPending,
            onClick: closeRemoval,
          }}
        >
          {/* The room for a failure is kept, so it moves no button of the window (UL-836). */}
          <div className="flex min-h-48 flex-col gap-3" aria-busy={removeMember.isPending}>
            <Typography as="p" className={cn('wrap-anywhere', isHidden && 'invisible')}>
              {t(removal.member.blocked ? 'removeDialog.bodyBlocked' : 'removeDialog.body', {
                name: removal.member.name,
              })}
            </Typography>
            {removeMember.isError && removal.isShown ? (
              <Alert
                palette="danger"
                title={t('removeDialog.failed')}
                description={errorDescription(
                  removeMember.error,
                  tCommon('errors.network'),
                  errorText,
                )}
              />
            ) : null}
            <WaitingNote isShown={isHidden}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
          </div>
        </Modal>
      ) : null}

      <Modal
        isShown={leaveOpen}
        onClose={closeLeave}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusAfterWindow(leaveButtonRef.current);
        }}
        title={t('leave.title')}
        size="s"
        primaryAction={{
          label: t('leave.button'),
          palette: 'danger',
          disabled: leave.isPending || isHidden,
          onClick: () => {
            if (!canLeave || leave.isPending) return;
            leave.mutate({ slug: workspaceSlug, key: projectKey });
          },
        }}
        secondaryAction={{
          label: tCommon('actions.cancel'),
          disabled: leave.isPending,
          onClick: closeLeave,
        }}
      >
        <div className="flex min-h-48 flex-col gap-3" aria-busy={leave.isPending}>
          <Typography as="p">{t('leave.body')}</Typography>
          {/* A 404 closes the window: the person is out already, nothing failed. */}
          {leave.isError && !hasApiStatus(leave.error, 404) ? (
            <Alert
              palette="danger"
              title={t('leave.failed')}
              description={errorDescription(leave.error, tCommon('errors.network'), errorText)}
            />
          ) : null}
          <WaitingNote isShown={isHidden}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
        </div>
      </Modal>
    </main>
  );
}
