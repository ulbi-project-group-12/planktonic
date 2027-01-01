'use client';

import { useTranslations } from 'next-intl';
import { type RefObject, useEffect, useId, useRef, useState } from 'react';
import { LinkTaskPullRequestRequestSchema } from '@app/contracts';
import type { TaskPullRequest } from '@/entities/task';
import { useApiErrorText } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Button, Field, Input, Modal, WaitingNote } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import type { ManualPullRequestLink } from '../model/use-manual-pull-request-link';

interface DialogProps {
  taskKey: string;
  isShown: boolean;
  byHand: ManualPullRequestLink;
  /** The pull requests are not confirmed since a reconnect (UL-1123): nothing is sent. */
  isWaiting: boolean;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * The error of the last press. After it the focus goes to `target`, since a button that was sending
 * has lost it. An answer belongs to the opening of the dialog that asked for it (`ask`): one that comes
 * later must not touch what is typed there now, so its error is told in a toast.
 */
function useDialogError(isShown: boolean, target: RefObject<HTMLElement | null>) {
  const [error, setError] = useState<string>();
  // Also when the dialog went away by itself: it opens for another one without that error.
  const [wasShown, setWasShown] = useState(isShown);
  if (wasShown !== isShown) {
    setWasShown(isShown);
    setError(undefined);
  }
  const openingRef = useRef(0);
  useEffect(() => {
    openingRef.current += 1;
  }, [isShown]);
  useEffect(() => {
    if (error !== undefined) target.current?.focus();
  }, [error, target]);
  const clear = () => {
    setError(undefined);
  };
  const ask = () => {
    const opening = openingRef.current;
    const isCurrent = () => openingRef.current === opening;
    clear();
    return {
      isCurrent,
      fail: (text: string) => {
        if (isCurrent()) setError(text);
        else toast({ palette: 'danger', title: text });
      },
    };
  };
  return { error, clear, ask };
}

/** Always there and always as high, so it is read aloud and moves no button. */
function ErrorSlot({ id, error }: { id?: string; error: string | undefined }) {
  return (
    <p id={id} role="alert" className="h-12 overflow-y-auto text-caption text-danger">
      {error}
    </p>
  );
}

/** Links a pull request by its address (UL-334). A refused address stays in the field. */
export function LinkPullRequestDialog({
  taskKey,
  isShown,
  byHand,
  isWaiting,
  onClose,
  onCloseAutoFocus,
}: DialogProps) {
  const t = useTranslations('task.pullRequests');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const errorId = useId();
  const [url, setUrl] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const { error, clear, ask } = useDialogError(isShown, inputRef);

  const close = () => {
    setUrl('');
    clear();
    onClose();
  };

  const submit = async () => {
    if (byHand.isSending || isWaiting) return;
    const { isCurrent, fail } = ask();
    const parsed = LinkTaskPullRequestRequestSchema.safeParse({ url });
    if (!parsed.success) {
      // After the render that has emptied the slot: the same text again is read aloud again.
      await Promise.resolve();
      fail(errorText({ code: 'github.pull_request_url_invalid' }));
      return;
    }
    const outcome = await byHand.link(parsed.data.url);
    if (!outcome) return;
    if (outcome.error !== undefined) {
      fail(outcome.error);
      return;
    }
    toast({ palette: 'success', title: t('linked', { taskKey }) });
    if (isCurrent()) close();
  };

  return (
    <Modal
      isShown={isShown}
      onClose={close}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('linkLabel')}
      size="m"
    >
      <form
        noValidate
        className="flex flex-col gap-2 pt-2"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label={t('address')} hint={t('linkHint')} required>
          <Input
            ref={inputRef}
            autoFocus
            type="url"
            inputMode="url"
            autoComplete="off"
            placeholder={t('addressPlaceholder')}
            aria-invalid={error !== undefined}
            aria-describedby={errorId}
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
            }}
          />
        </Field>
        <ErrorSlot id={errorId} error={error} />
        <WaitingNote isShown={isWaiting}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
        <div className="flex justify-end gap-3">
          <Button type="button" variant="secondary" onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          <Button type="submit" disabled={isWaiting} loading={byHand.isSending}>
            {t('link')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

interface UnlinkDialogProps extends DialogProps {
  /** The one to unlink; it stays while the window fades out. */
  pullRequest: TaskPullRequest | undefined;
  /** Before the dialog closes: the button that opened it is about to go. */
  onUnlinked: () => void;
}

/** Asks before a link made by hand is taken back (UL-334). */
export function UnlinkPullRequestDialog({
  taskKey,
  pullRequest,
  isShown,
  byHand,
  isWaiting,
  onClose,
  onUnlinked,
  onCloseAutoFocus,
}: UnlinkDialogProps) {
  const t = useTranslations('task.pullRequests');
  const tCommon = useTranslations('common');
  const confirmRef = useRef<HTMLButtonElement>(null);
  const { error, clear, ask } = useDialogError(isShown, confirmRef);

  const close = () => {
    clear();
    onClose();
  };

  const confirm = async ({ id }: TaskPullRequest) => {
    const { isCurrent, fail } = ask();
    const outcome = await byHand.unlink(id);
    if (!outcome) return;
    if (outcome.error !== undefined) {
      fail(outcome.error);
      return;
    }
    toast({ palette: 'success', title: t('unlinked') });
    if (!isCurrent()) return;
    onUnlinked();
    close();
  };

  return (
    <Modal
      isShown={isShown}
      onClose={close}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('unlinkTitle')}
      size="s"
    >
      {pullRequest ? (
        <div className="flex flex-col gap-2">
          <p className={cn('wrap-anywhere', isWaiting && 'invisible')}>
            {t('unlinkText', { number: pullRequest.number, title: pullRequest.title, taskKey })}
          </p>
          <ErrorSlot error={error} />
          <WaitingNote isShown={isWaiting}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
          <div className="flex justify-end gap-3">
            <Button type="button" variant="secondary" onClick={close}>
              {tCommon('actions.cancel')}
            </Button>
            <Button
              ref={confirmRef}
              type="button"
              palette="danger"
              disabled={isWaiting}
              loading={byHand.isSending}
              onClick={() => {
                void confirm(pullRequest);
              }}
            >
              {t('unlink')}
            </Button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
