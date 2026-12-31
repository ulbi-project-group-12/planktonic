'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { type MouseEvent, useRef, useState } from 'react';
import {
  ADMIN_USER_REASON_MAX_LENGTH,
  ADMIN_USER_REASON_MIN_LENGTH,
  AdminUserActionRequestSchema,
} from '@app/contracts';
import { useAdminHidden } from '@/entities/platform-admin';
import {
  type AdminUser200,
  getAdminUserQueryKey,
  getApiErrorCode,
  getApiIssues,
  getSessionStamp,
  hasApiStatus,
  isApiError,
  useAdminBanUser,
  useAdminSignOutUser,
  useAdminUnbanUser,
  useApiErrorText,
} from '@/shared/api';
import { Alert, Button, Field, Modal, Textarea, Typography } from '@/shared/ui';
import {
  applyToUserCard,
  type CachedUserCard,
  dropOtherAdminReads,
  forgetReason,
  keepReason,
  nextOrder,
  readReason,
  type UserAction,
} from '../model/admin-user-cache';

const TEXTS = {
  ban: { label: 'ban', title: 'banTitle', note: 'banNote', hint: 'banReasonHint' },
  unban: { label: 'unban', title: 'unbanTitle', note: 'unbanNote', hint: 'unbanReasonHint' },
  signOut: { label: 'signOut', title: 'signOutTitle', note: 'signOutNote', hint: 'reasonHint' },
} as const;

type Outcome =
  { kind: 'banned' | 'alreadyBanned' | 'unbanned' } | { kind: 'signedOut'; count: number };

/**
 * Block, unblock and sign out everywhere on a user's card (UL-957). What the card shows afterwards
 * comes from the api's answer: a read of the card is a journal record, so nothing reads it again.
 */
export function UserActions({
  user,
  readAt,
  onGone,
}: Readonly<{
  user: AdminUser200;
  readAt: number;
  /** An action found that the user is deleted: the card and these buttons are about to go. */
  onGone: () => void;
}>) {
  const t = useTranslations('admin.users.actions');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const queryClient = useQueryClient();
  const hidden = useAdminHidden();
  const ban = useAdminBanUser();
  const unban = useAdminUnbanUser();
  const signOut = useAdminSignOutUser();

  const [action, setAction] = useState<UserAction>('ban');
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [fieldError, setFieldError] = useState<string>();
  const [failure, setFailure] = useState<{ text: string; unknown: boolean }>();
  const [sending, setSending] = useState(false);
  /** Stops a second press before the disabled button is drawn. */
  const sendingRef = useRef(false);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  /** What the last action did, for as long as the card it left is the one on screen. */
  const [done, setDone] = useState<{ outcome: Outcome; readAt: number }>();

  const openDialog = (next: UserAction, event: MouseEvent<HTMLButtonElement>) => {
    openerRef.current = event.currentTarget;
    setAction(next);
    setReason(readReason(queryClient, user.id, next));
    setFieldError(undefined);
    setFailure(undefined);
    setDone(undefined);
    setOpen(true);
  };

  const close = () => {
    if (!sendingRef.current) setOpen(false);
  };

  /** Sends the action and puts its answer on the card. `false`: the session is another one now. */
  const send = async (sent: UserAction, text: string): Promise<boolean> => {
    const session = getSessionStamp();
    const queryKey = getAdminUserQueryKey(user.id);
    const variables = { userId: user.id, data: { reason: text } };
    const sentOrder = nextOrder();

    const answer =
      sent === 'signOut'
        ? await signOut.mutateAsync(variables)
        : await (sent === 'ban' ? ban : unban).mutateAsync(variables);
    if (session !== getSessionStamp()) return false;
    // A read of the card that was asked before the change must not land over its answer.
    await queryClient.cancelQueries({ queryKey, exact: true });
    if (session !== getSessionStamp()) return false;
    dropOtherAdminReads(queryClient);
    forgetReason(queryClient, user.id, sent);

    // Nobody sees the message of an answer that does not reach the card: its buttons are gone.
    if ('revokedCount' in answer) {
      // Only the sessions are known to have changed, so the card keeps its "as of" time: the one
      // it has now, as a Refresh may have ended while the action was on its way.
      const asOf = queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
      const change = (card: CachedUserCard) => ({ ...card, sessions: [] });
      applyToUserCard(queryClient, user.id, sentOrder, change, asOf);
      setDone({ outcome: { kind: 'signedOut', count: answer.revokedCount }, readAt: asOf });
    } else {
      const answeredAt = Date.now();
      applyToUserCard(queryClient, user.id, sentOrder, () => answer, answeredAt);
      // A ban of a banned account changes nothing: another admin's reason stays, no letter goes.
      const kind =
        sent === 'unban'
          ? 'unbanned'
          : answer.deactivationReason === text
            ? 'banned'
            : 'alreadyBanned';
      setDone({ outcome: { kind }, readAt: answeredAt });
    }
    return true;
  };

  const refused = async (error: unknown, session: string) => {
    const code = getApiErrorCode(error)?.code;
    if (code === 'admin.user_not_found') {
      const queryKey = getAdminUserQueryKey(user.id);
      await queryClient.cancelQueries({ queryKey, exact: true });
      if (session !== getSessionStamp()) return;
      dropOtherAdminReads(queryClient);
      onGone();
      // The card shows "no such user" and nothing of them, as after a read that says so.
      queryClient
        .getQueryCache()
        .find({ queryKey, exact: true })
        ?.setState({ data: undefined, error: error as Error, status: 'error' });
      return;
    }
    const issue = hasApiStatus(error, 400) ? getApiIssues(error)[0] : undefined;
    if (issue) {
      setFieldError(apiErrorText(issue));
    } else {
      // No answer, or a 5xx: the change may have been made.
      const unknown = !isApiError(error) || error.status >= 500;
      if (unknown) dropOtherAdminReads(queryClient);
      setFailure({
        text: isApiError(error) ? apiErrorText(error) : tCommon('errors.network'),
        unknown,
      });
    }
    reasonRef.current?.focus();
  };

  const confirm = async () => {
    if (sendingRef.current) return;
    const parsed = AdminUserActionRequestSchema.safeParse({ reason });
    if (!parsed.success) {
      const code = parsed.error.issues[0]?.code;
      setFieldError(
        code === 'too_small'
          ? t('reasonTooShort', { min: ADMIN_USER_REASON_MIN_LENGTH })
          : code === 'too_big'
            ? t('reasonTooLong', { max: ADMIN_USER_REASON_MAX_LENGTH })
            : apiErrorText({ code: 'validation.null_character' }),
      );
      reasonRef.current?.focus();
      return;
    }
    sendingRef.current = true;
    setSending(true);
    setFieldError(undefined);
    setFailure(undefined);
    const session = getSessionStamp();
    try {
      if (await send(action, parsed.data.reason)) setOpen(false);
    } catch (error) {
      if (session === getSessionStamp()) await refused(error, session);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const banned = user.deactivatedAt !== null;
  const texts = TEXTS[action];

  const outcomeText = (outcome: Outcome) =>
    outcome.kind === 'signedOut' ? t('signedOut', { count: outcome.count }) : t(outcome.kind);

  return (
    <div className="flex flex-col gap-2">
      {/* One under the other on a phone, so a longer label cannot move a button to another row. */}
      <div className="flex flex-col gap-2 desktop-s:flex-row">
        <Button
          variant="secondary"
          size="s"
          onClick={(event) => {
            openDialog('signOut', event);
          }}
        >
          {t('signOut')}
        </Button>
        <Button
          variant={banned ? 'secondary' : 'subtle'}
          palette={banned ? 'primary' : 'danger'}
          size="s"
          onClick={(event) => {
            openDialog(banned ? 'unban' : 'ban', event);
          }}
        >
          {t(banned ? 'unban' : 'ban')}
        </Button>
      </div>
      {/*
        The place is kept: the message must not push the card down when it arrives. `aria-live`
        is spelled out because the dialog hides the page from screen readers while it is open, and
        the library that does it leaves such an element alone. So the outcome is announced.
      */}
      <p
        role="status"
        aria-live="polite"
        className="min-h-8 text-caption text-fg-secondary desktop-s:min-h-4"
      >
        {done?.readAt === readAt ? outcomeText(done.outcome) : null}
      </p>

      <Modal
        isShown={open && !hidden}
        onClose={close}
        onCloseAutoFocus={() => {
          openerRef.current?.focus();
        }}
        title={t(texts.title)}
        primaryAction={{
          label: t(texts.label),
          palette: action === 'unban' ? 'primary' : 'danger',
          disabled: sending,
          onClick: () => void confirm(),
        }}
        secondaryAction={{
          label: tCommon('actions.cancel'),
          disabled: sending,
          onClick: close,
        }}
      >
        <div className="flex flex-col gap-4">
          <Typography as="p" size="body-s" weight="700" className="break-words">
            {`${user.name} · ${user.email}`}
          </Typography>
          <Typography as="p" size="body-s" color="text-secondary">
            {t(texts.note)}
          </Typography>
          {failure ? (
            <Alert
              palette="danger"
              title={t(failure.unknown ? 'unknownTitle' : 'failed')}
              description={failure.unknown ? `${failure.text} ${t('unknown')}` : failure.text}
            />
          ) : null}
          <Field
            label={t('reason')}
            hint={t(texts.hint, {
              min: ADMIN_USER_REASON_MIN_LENGTH,
              max: ADMIN_USER_REASON_MAX_LENGTH,
            })}
            error={fieldError}
            required
          >
            <Textarea
              ref={reasonRef}
              value={reason}
              readOnly={sending}
              onChange={(event) => {
                setReason(event.target.value);
                keepReason(queryClient, user.id, action, event.target.value);
                setFieldError(undefined);
              }}
              rows={3}
            />
          </Field>
        </div>
      </Modal>
    </div>
  );
}
