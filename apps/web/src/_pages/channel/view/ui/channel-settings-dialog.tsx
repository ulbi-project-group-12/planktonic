'use client';

import { useEffect, useRef, useState } from 'react';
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
import { Alert, Button, Field, Input, Modal, Textarea, Typography } from '@/shared/ui';

interface ChannelSettingsDialogProps {
  workspaceSlug: string;
  channelId: string;
  initialValues: ChannelFormValues;
}

/**
 * Channel settings modal (UL-180): rename, change description and archive. The server is the
 * source of truth for the right to manage; the dialog mirrors the project-edit form pattern.
 */
export function ChannelSettingsDialog({
  workspaceSlug,
  channelId,
  initialValues,
}: ChannelSettingsDialogProps) {
  const t = useTranslations('channel.settings');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const fieldError = useChannelFieldError();
  const [isOpen, setIsOpen] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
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

  const close = () => {
    setIsOpen(false);
    setConfirmArchive(false);
    update.reset();
  };

  // Reset the form to the latest server values whenever the dialog is opened.
  const wasOpenRef = useRef(false);
  const dialogSessionRef = useRef(0);
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      dialogSessionRef.current += 1;
      reset(initialValues);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, initialValues, reset]);

  const onSubmit = handleSubmit(
    async (values) => {
      if (update.isPending) return;
      const requestSession = dialogSessionRef.current;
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
          }
          return;
        }
        if (!isApiError(error)) return;
        if (mapIssuesToFields(error, values, getValues, setError, errorText)) return;
      }
    },
    () => {
      update.reset();
    },
  );

  const handleArchive = async () => {
    if (update.isPending) return;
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
      <Button
        type="button"
        variant="secondary"
        size="s"
        onClick={() => {
          setIsOpen(true);
        }}
      >
        {t('open')}
      </Button>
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
                onClick: () => {
                  void handleArchive();
                },
              }
            : {
                label: tCommon('actions.save'),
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
          ) : update.isError &&
            !(hasApiStatus(update.error, 409) && errors.name && !confirmArchive) ? (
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
                <Input {...register('name')} />
              </Field>
              <Field label={t('descriptionLabel')} error={fieldError(errors.description)}>
                <Textarea rows={3} {...register('description')} />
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
        </div>
      </Modal>
    </>
  );
}

/**
 * Maps `{ issues: [{ path, code, message }] }` from a 400 onto the matching fields, as text in
 * the interface language. An issue is about the value that was sent: when the user has changed
 * the field during the request, it is recognised but not shown. Returns false when the error
 * carries no recognisable field issues.
 */
function mapIssuesToFields(
  error: unknown,
  sent: ChannelFormValues,
  getValues: () => ChannelFormValues,
  setError: UseFormSetError<ChannelFormValues>,
  errorText: (issue: { code?: string; message?: string }) => string,
): boolean {
  let recognised = false;
  for (const issue of getApiIssues(error)) {
    if (issue.path !== 'name' && issue.path !== 'description') continue;
    recognised = true;
    const current = getValues()[issue.path]?.trim();
    if (current === sent[issue.path])
      setError(issue.path, { type: 'server', message: errorText(issue) });
  }
  return recognised;
}
