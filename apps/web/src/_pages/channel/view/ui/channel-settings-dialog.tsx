'use client';

import { type RefObject, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, type UseFormSetError } from 'react-hook-form';
import {
  channelFormSchema,
  type ChannelFormValues,
  useChannelFieldError,
  useUpdateChannel,
} from '@/entities/channel';
import { getApiIssues, hasApiStatus, isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input, Modal, Textarea, Typography, WaitingNote } from '@/shared/ui';
import { type DialogOpener, useExternalOpen } from './use-external-open';

interface ChannelSettingsDialogProps {
  workspaceSlug: string;
  channelId: string;
  initialValues: ChannelFormValues;
  /**
   * The values are not confirmed since a reconnect (UL-1120): an open form keeps what was typed,
   * shows nothing else and is not saved.
   */
  isWaiting?: boolean;
  /** The header's `⋯` menu opens the dialog (UL-1081). */
  openRef: RefObject<DialogOpener | null>;
}

/**
 * Channel settings modal (UL-180): rename, change description and archive. The server is the
 * source of truth for the right to manage; the dialog mirrors the project-edit form pattern.
 */
export function ChannelSettingsDialog({
  workspaceSlug,
  channelId,
  initialValues,
  isWaiting = false,
  openRef,
}: ChannelSettingsDialogProps) {
  const t = useTranslations('channel.settings');
  const tCommon = useTranslations('common');
  const tComposer = useTranslations('chat.composer');
  const errorText = useApiErrorText();
  const fieldError = useChannelFieldError();
  const [isOpen, setIsOpen] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  // True while the last save error is already shown next to a field: the general banner would
  // only repeat it.
  const [errorShownOnField, setErrorShownOnField] = useState(false);
  const update = useUpdateChannel(workspaceSlug, channelId);

  const {
    register,
    handleSubmit,
    setError,
    getValues,
    reset,
    formState: { errors },
  } = useForm<ChannelFormValues>({
    resolver: zodResolver(channelFormSchema),
    defaultValues: initialValues,
  });

  // Not `dirtyFields`: text typed back to what it was would go from under the cursor.
  const [typed, setTyped] = useState<readonly string[]>([]);
  const noteTyped = (event: { target: { name: string } }) => {
    const { name } = event.target;
    setTyped((names) => (names.includes(name) ? names : [...names, name]));
  };
  const untypedClass = (field: keyof ChannelFormValues) =>
    isWaiting && !typed.includes(field) ? 'invisible' : undefined;

  const close = () => {
    setIsOpen(false);
    setConfirmArchive(false);
    setErrorShownOnField(false);
    update.reset();
  };

  const show = () => {
    setIsOpen(true);
  };
  useExternalOpen(openRef, isOpen, show);

  // Reset the form to the latest server values whenever the dialog is opened.
  const wasOpenRef = useRef(false);
  const dialogSessionRef = useRef(0);
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      dialogSessionRef.current += 1;
      reset(initialValues);
      setTyped([]);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, initialValues, reset]);

  const onSubmit = handleSubmit(
    async (values) => {
      if (update.isPending || isWaiting) return;
      const requestSession = dialogSessionRef.current;
      setErrorShownOnField(false);
      try {
        await update.mutateAsync({ slug: workspaceSlug, channelId, data: values });
        // If the dialog was closed and reopened while the request was in flight, leave the new
        // session alone: do not overwrite its form or close it.
        if (requestSession !== dialogSessionRef.current) return;
        // Update the form's default values to the values we just saved, so a later close/open
        // cycle never reverts to stale props captured by an old closure.
        reset(values);
        close();
      } catch (error) {
        if (hasApiStatus(error, 409)) {
          if (getValues('name').trim() === values.name) {
            setError(
              'name',
              { type: 'server', message: errorText({ code: 'channel.name_taken' }) },
              { shouldFocus: true },
            );
            setErrorShownOnField(true);
          }
          return;
        }
        if (!isApiError(error)) return;
        setErrorShownOnField(mapIssuesToFields(error, values, getValues, setError, errorText));
      }
    },
    () => {
      update.reset();
    },
  );

  const handleArchive = async () => {
    if (update.isPending) return;
    setErrorShownOnField(false);
    try {
      await update.mutateAsync({ slug: workspaceSlug, channelId, data: { archived: true } });
      close();
    } catch {
      // The mutation error is already surfaced by `update.error`; do not swallow it silently.
    }
  };

  const forbidden = hasApiStatus(update.error, 403);

  return (
    <>
      <Modal
        isShown={isOpen}
        onClose={close}
        title={t('title')}
        size="m"
        primaryAction={
          confirmArchive
            ? {
                label: t('archive.confirm'),
                palette: 'danger',
                disabled: isWaiting,
                onClick: () => {
                  void handleArchive();
                },
              }
            : {
                label: tCommon('actions.save'),
                disabled: isWaiting,
                onClick: () => {
                  void onSubmit();
                },
              }
        }
        secondaryAction={
          confirmArchive
            ? {
                label: tCommon('actions.cancel'),
                onClick: () => {
                  setConfirmArchive(false);
                },
              }
            : {
                label: tCommon('actions.cancel'),
                onClick: () => {
                  close();
                },
              }
        }
      >
        <div className="flex flex-col gap-4">
          {forbidden ? (
            <Alert
              palette="danger"
              title={t('forbidden.title')}
              description={t('forbidden.hint')}
            />
          ) : update.isError && !(errorShownOnField && !confirmArchive) ? (
            <Alert palette="danger" title={t('failed.title')} description={t('failed.hint')} />
          ) : null}

          {confirmArchive ? (
            <>
              <Typography as="p">{t('archive.description')}</Typography>
              <Alert
                palette="warning"
                title={t('archive.title')}
                description={t('archive.irreversible')}
              />
            </>
          ) : (
            <form
              id="channel-settings-form"
              onSubmit={onSubmit}
              noValidate
              className="flex flex-col gap-5"
            >
              <Field label={t('nameLabel')} error={fieldError(errors.name)}>
                <Input
                  {...register('name', { onChange: noteTyped })}
                  className={untypedClass('name')}
                />
              </Field>
              <Field label={t('descriptionLabel')} error={fieldError(errors.description)}>
                <Textarea
                  rows={3}
                  {...register('description', { onChange: noteTyped })}
                  className={untypedClass('description')}
                />
              </Field>
              <Button
                type="button"
                variant="secondary"
                palette="danger"
                onClick={() => {
                  setConfirmArchive(true);
                }}
              >
                {t('archive.button')}
              </Button>
            </form>
          )}
          <WaitingNote isShown={isWaiting}>{tComposer('sendWaitsForPage')}</WaitingNote>
        </div>
      </Modal>
    </>
  );
}

/**
 * Maps `{ issues: [{ path, code, message }] }` from a 400 onto the matching fields, as text in
 * the interface language. An issue is about the value that was sent: when the user has changed
 * the field during the request, it is recognised but not shown. Returns whether at least one
 * issue is now shown on a field (then the general banner stays hidden).
 */
function mapIssuesToFields(
  error: unknown,
  sent: ChannelFormValues,
  getValues: () => ChannelFormValues,
  setError: UseFormSetError<ChannelFormValues>,
  errorText: (issue: { code?: string; message?: string }) => string,
): boolean {
  let shown = false;
  for (const issue of getApiIssues(error)) {
    if (issue.path !== 'name' && issue.path !== 'description') continue;
    const current = getValues()[issue.path]?.trim();
    if (current === sent[issue.path]) {
      setError(issue.path, { type: 'server', message: errorText(issue) });
      shown = true;
    }
  }
  return shown;
}
