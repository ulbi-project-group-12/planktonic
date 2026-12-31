'use client';

import { useParams } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';
import {
  AdminLink,
  AdminLoadError,
  AdminPage,
  CardBlock,
  CardFact,
  CardSkeleton,
  ON_DEMAND_READ,
  NoSuchRecord,
  RefreshButton,
} from '@/entities/platform-admin';
import { getApiErrorCode, useAdminUser } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Chip, Typography } from '@/shared/ui';
import { OvertakenAnswerError, readUserCard } from '../model/admin-user-cache';
import { UserActions } from './user-actions';
import { UserBadges } from './user-badges';

const ROLE_LABELS = { OWNER: 'roleOwner', ADMIN: 'roleAdmin', MEMBER: 'roleMember' } as const;

/** One user's card (UL-564). Reading it is journaled (`admin.user.view`). */
export function AdminUserPage() {
  const t = useTranslations('admin.users');
  const tCommon = useTranslations('admin.common');
  const format = useFormatter();
  const { userId } = useParams<{ userId: string }>();
  const user = useAdminUser(userId, {
    query: { ...ON_DEMAND_READ, queryFn: readUserCard(userId) },
  });
  const overtaken = user.error instanceof OvertakenAnswerError;
  const missing = getApiErrorCode(user.error)?.code === 'admin.user_not_found';
  const data = missing ? undefined : user.data;
  /** An action found the user deleted: the buttons that had the focus are gone with the card. */
  const goneRef = useRef(false);
  const goneTextRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!missing || !goneRef.current) return;
    goneRef.current = false;
    goneTextRef.current?.focus();
  }, [missing]);

  const when = (value: string) => format.dateTime(new Date(value), 'dateTime');
  const yesNo = (value: boolean) => (value ? tCommon('yes') : tCommon('no'));

  return (
    <AdminPage
      title={data?.name ?? t('title')}
      subtitle={<span className="block min-h-5">{data?.email}</span>}
      asOf={data ? user.dataUpdatedAt : 0}
      back={
        <AdminLink href={routes.adminUsers()} className="self-start text-body-s">
          {t('back')}
        </AdminLink>
      }
      actions={
        missing ? null : (
          <RefreshButton
            busy={user.isFetching}
            onRefresh={() => void user.refetch({ cancelRefetch: false })}
          />
        )
      }
    >
      {missing ? (
        <div ref={goneTextRef} tabIndex={-1}>
          <NoSuchRecord text={t('notFound')} />
        </div>
      ) : null}
      {overtaken ? (
        <Alert palette="warning" title={t('overtaken')} description={t('overtakenHint')} />
      ) : null}
      {user.error && !missing && !overtaken ? (
        <AdminLoadError
          error={user.error}
          onRetry={() => void user.refetch({ cancelRefetch: false })}
        />
      ) : null}
      {user.isPending ? <CardSkeleton label={tCommon('loading')} /> : null}

      {data ? (
        <>
          <div className="flex flex-col gap-2">
            {/* Two lines on a phone: a block adds them, and nothing under them may move. */}
            <div className="flex min-h-12 flex-wrap content-center items-center gap-2 desktop-s:min-h-6">
              <UserBadges platformRole={data.platformRole} deactivatedAt={data.deactivatedAt} />
              {data.deactivatedAt === null ? null : (
                <Typography size="caption" color="text-secondary">
                  {t('deactivatedSince', { date: when(data.deactivatedAt) })}
                </Typography>
              )}
            </div>
            {/* The api refuses both for a platform admin, and so for oneself: no buttons. */}
            {data.platformRole === null && !data.sessions.some((session) => session.current) ? (
              <UserActions
                key={data.id}
                user={data}
                readAt={user.dataUpdatedAt}
                onGone={() => {
                  goneRef.current = true;
                }}
              />
            ) : null}
          </div>
          <div className="grid grid-cols-1 items-start gap-4 desktop-s:grid-cols-2">
            <CardBlock title={t('account')}>
              <dl className="flex flex-col gap-2">
                <CardFact label={t('colEmail')}>{yesNo(data.emailVerified)}</CardFact>
                <CardFact label={t('timeZone')}>{data.tz}</CardFact>
                <CardFact label={t('language')}>{data.locale ?? '—'}</CardFact>
                <CardFact label={t('colLastActive')}>
                  {data.lastActiveAt === null ? t('never') : when(data.lastActiveAt)}
                </CardFact>
              </dl>
            </CardBlock>

            <CardBlock title={t('signIn')}>
              <dl className="flex flex-col gap-2">
                <CardFact label={t('password')}>{yesNo(data.signIn.password)}</CardFact>
                <CardFact label={t('passkeys')}>
                  {format.number(data.signIn.passkeys, 'integer')}
                </CardFact>
                <CardFact label={t('providers')}>
                  {data.signIn.providers.length === 0 ? (
                    t('none')
                  ) : (
                    <ul>
                      {data.signIn.providers.map(({ provider, login }) => (
                        <li key={`${provider}:${login}`}>{`${provider}: ${login}`}</li>
                      ))}
                    </ul>
                  )}
                </CardFact>
                <CardFact label={t('twoFactor')}>
                  {data.signIn.twoFactorEnabled ? t('on') : t('off')}
                </CardFact>
              </dl>
            </CardBlock>

            <CardBlock title={t('workspaces')}>
              {data.workspaces.length === 0 ? (
                <Typography as="p" size="body-s" color="text-muted">
                  {t('noWorkspaces')}
                </Typography>
              ) : (
                <ul className="flex flex-col gap-2">
                  {data.workspaces.map((workspace) => (
                    <li key={workspace.id} className="flex items-baseline justify-between gap-3">
                      <AdminLink
                        href={routes.adminWorkspace(workspace.id)}
                        className="min-w-0 text-body-s break-words"
                      >
                        {workspace.name}
                      </AdminLink>
                      <Chip fill="neutral">{t(ROLE_LABELS[workspace.role])}</Chip>
                    </li>
                  ))}
                </ul>
              )}
            </CardBlock>

            <CardBlock title={t('sessions')}>
              {data.sessions.length === 0 ? (
                <Typography as="p" size="body-s" color="text-muted">
                  {t('noSessions')}
                </Typography>
              ) : (
                <ul className="flex max-h-96 flex-col divide-y divide-line overflow-y-auto">
                  {data.sessions.map((session) => (
                    <li key={session.id} className="flex flex-col gap-1 py-2 first:pt-0">
                      {session.current ? (
                        <Chip className="self-start">{t('thisSession')}</Chip>
                      ) : null}
                      <dl className="flex flex-col gap-1">
                        <CardFact label={t('sessionCreated')}>{when(session.createdAt)}</CardFact>
                        <CardFact label={t('sessionUsed')}>{when(session.lastUsedAt)}</CardFact>
                        <CardFact label={t('sessionExpires')}>{when(session.expiresAt)}</CardFact>
                      </dl>
                    </li>
                  ))}
                </ul>
              )}
            </CardBlock>

            {/* Last: it comes and goes with a block, and nothing under it can be moved. */}
            {data.deactivatedAt === null || data.deactivationReason === null ? null : (
              <CardBlock title={t('blockReason')}>
                <Typography as="p" size="body-s" className="wrap-anywhere whitespace-pre-wrap">
                  {data.deactivationReason}
                </Typography>
              </CardBlock>
            )}
          </div>
        </>
      ) : null}
    </AdminPage>
  );
}
