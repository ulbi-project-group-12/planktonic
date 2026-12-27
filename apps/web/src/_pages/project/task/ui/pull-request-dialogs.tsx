'use client';

import { useTranslations } from 'next-intl';
import { type RefObject, useEffect, useId, useRef, useState } from 'react';
import { LinkTaskPullRequestRequestSchema } from '@app/contracts';
import type { TaskPullRequest } from '@/entities/task';
import { useApiErrorText } from '@/shared/api';
import { Button, Field, Input, Modal } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import type { ManualPullRequestLink } from '../model/use-manual-pull-request-link';

interface DialogProps {
  taskKey: string;
  isShown: boolean;
  byHand: ManualPullRequestLink;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * The error of the last press. After it the focus goes to `target`, since a button that was sending
 * has lost it. An answer that comes when the dialog is closed already is told in a toast.
 */
function useDialogError(isShown: boolean, target: RefObject<HTMLElement | null>) {
  const [error, setError] = useState<string>();
  const isShownRef = useRef(isShown);
  useEffect(() => {
    isShownRef.current = isShown;
  }, [isShown]);
  useEffect(() => {
    if (error !== undefined) target.current?.focus();
  }, [error, target]);
  const fail = (text: string) => {
    if (isShownRef.current) setError(text);
    else toast({ palette: 'danger', title: text });
  };
  return {
    error,
    fail,
    clear: () => {
      setError(undefined);
    },
  };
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
  onClose,
  onCloseAutoFocus,
}: DialogProps) {
  const t = useTranslations('task.pullRequests');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const errorId = useId();
  const [url, setUrl] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const { error, fail, clear } = useDialogError(isShown, inputRef);

  const close = () => {
    setUrl('');
    clear();
    onClose();
  };

  const submit = async () => {
    if (byHand.isSending) return;
    clear();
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
    close();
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
        <Field label={t('address')} hint={t('linkHint')}>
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
        <div className="flex justify-end gap-3">
          <Button type="button" variant="secondary" onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          <Button type="submit" loading={byHand.isSending}>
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
  onClose,
  onUnlinked,
  onCloseAutoFocus,
}: UnlinkDialogProps) {
  const t = useTranslations('task.pullRequests');
  const tCommon = useTranslations('common');
  const confirmRef = useRef<HTMLButtonElement>(null);
  const { error, fail, clear } = useDialogError(isShown, confirmRef);

  const close = () => {
    clear();
    onClose();
  };

  const confirm = async ({ number }: TaskPullRequest) => {
    clear();
    const outcome = await byHand.unlink(number);
    if (!outcome) return;
    if (outcome.error !== undefined) {
      fail(outcome.error);
      return;
    }
    toast({ palette: 'success', title: t('unlinked') });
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
          <p className="wrap-anywhere">
            {t('unlinkText', { number: pullRequest.number, title: pullRequest.title, taskKey })}
          </p>
          <ErrorSlot error={error} />
          <div className="flex justify-end gap-3">
            <Button type="button" variant="secondary" onClick={close}>
              {tCommon('actions.cancel')}
            </Button>
            <Button
              ref={confirmRef}
              type="button"
              palette="danger"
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
