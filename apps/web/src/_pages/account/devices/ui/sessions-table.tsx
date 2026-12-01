'use client';

import { useState } from 'react';
import { MonitorSmartphone } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Button, Chip, Modal, Table, type TableColumn, Typography } from '@/shared/ui';
import { useTerminateOtherSessions, useTerminateSession, type AuthSession } from '../api/sessions';
import { browserTimeZone, formatLastActiveAt, formatSignedInAt } from '../model/session-time';

type RevokeTarget = AuthSession | 'others';

/** "Chrome 130 · Windows 11"; the server sends null for what it could not read from User-Agent. */
function deviceLabel(session: AuthSession, unknown: string): string {
  const parts = [session.browser, session.os].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : unknown;
}

interface SessionsTableProps {
  sessions: AuthSession[];
  now: Date;
  /** The message of a failed action; `undefined` when the next attempt starts. */
  onError: (message: string | undefined) => void;
}

export function SessionsTable({ sessions, now, onError }: SessionsTableProps) {
  const t = useTranslations('account.devices.sessions');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const format = useFormatter();
  // Until UL-155 gives the user a zone, dates follow the browser's, as before the i18n move.
  const timeZone = browserTimeZone();
  const device = (session: AuthSession) => deviceLabel(session, t('unknownDevice'));
  const terminateSession = useTerminateSession();
  const terminateOthers = useTerminateOtherSessions();
  const [revokeTarget, setRevokeTarget] = useState<RevokeTarget | null>(null);

  const otherCount = sessions.filter((session) => !session.isCurrent).length;
  // One action at a time: every "end" button is locked until the list has been reloaded, so a
  // second click cannot send the same DELETE again or race the first one.
  const isRevoking = terminateSession.isPending || terminateOthers.isPending;
  const isRevokingSession = (session: AuthSession) =>
    terminateSession.isPending && terminateSession.variables === session.id;

  const confirmRevoke = () => {
    if (revokeTarget === null || isRevoking) return;
    onError(undefined);
    const request =
      revokeTarget === 'others'
        ? terminateOthers.mutateAsync()
        : terminateSession.mutateAsync(revokeTarget.id);
    setRevokeTarget(null);
    request.catch((error: unknown) => {
      onError(
        isApiError(error) ? apiErrorText({ code: 'server.internal' }) : tCommon('errors.network'),
      );
    });
  };

  const columns: TableColumn<AuthSession>[] = [
    {
      id: 'device',
      header: t('columns.device'),
      // The longest text of the row: takes more of the free width than the two dates.
      width: 'minmax(160px, 1.5fr)',
      accessor: (session) => device(session),
      cell: (session) => (
        <span className="flex min-w-0 items-center gap-2">
          <MonitorSmartphone className="size-4 shrink-0 text-fg-muted" aria-hidden />
          <span className="truncate" title={device(session)}>
            {device(session)}
          </span>
        </span>
      ),
    },
    {
      id: 'signedInAt',
      header: t('columns.signedIn'),
      accessor: (session) => session.signedInAt,
      sortable: true,
      sortType: 'date',
      cell: (session) => formatSignedInAt(format, session.signedInAt, now, timeZone),
    },
    {
      id: 'lastActiveAt',
      header: t('columns.lastActive'),
      accessor: (session) => session.lastActiveAt,
      sortable: true,
      sortType: 'date',
      cell: (session) => (
        <span title={formatSignedInAt(format, session.lastActiveAt, now, timeZone)}>
          {formatLastActiveAt(format, session.lastActiveAt, now, timeZone) ?? t('justNow')}
        </span>
      ),
    },
    {
      id: 'revoke',
      header: '',
      width: 132,
      align: 'right',
      cell: (session) =>
        // The mark takes the place of the button: next to the name it left the name three letters.
        session.isCurrent ? (
          <Chip palette="brand" fill="subtle">
            {t('current')}
          </Chip>
        ) : (
          <Button
            variant="subtle"
            palette="danger"
            size="s"
            loading={isRevokingSession(session)}
            disabled={isRevoking}
            aria-label={t('revokeLabel', { device: device(session) })}
            onClick={() => {
              setRevokeTarget(session);
            }}
          >
            {t('revoke')}
          </Button>
        ),
    },
  ];

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <Typography as="p" size="body-s" color="text-secondary">
          {t('intro')}
        </Typography>
        {otherCount > 0 ? (
          <Button
            variant="subtle"
            palette="danger"
            loading={terminateOthers.isPending}
            disabled={isRevoking}
            onClick={() => {
              setRevokeTarget('others');
            }}
          >
            {t('revokeOthers')}
          </Button>
        ) : null}
      </div>

      <Table
        data={sessions}
        columns={columns}
        rowKey={(session) => session.id}
        caption={t('caption')}
        empty={<div className="px-3 py-8 text-center text-body-s text-fg-muted">{t('empty')}</div>}
      />

      <Modal
        isShown={revokeTarget !== null}
        onClose={() => {
          setRevokeTarget(null);
        }}
        title={revokeTarget === 'others' ? t('confirm.titleOthers') : t('confirm.titleOne')}
        size="s"
        secondaryAction={{
          label: tCommon('actions.cancel'),
          onClick: () => {
            setRevokeTarget(null);
          },
        }}
        primaryAction={{
          label: t('confirm.submit'),
          palette: 'danger',
          onClick: confirmRevoke,
        }}
      >
        {revokeTarget === 'others'
          ? t('confirm.bodyOthers')
          : revokeTarget
            ? t('confirm.bodyOne', { device: device(revokeTarget) })
            : null}
      </Modal>
    </section>
  );
}
