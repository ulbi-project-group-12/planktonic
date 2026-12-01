'use client';

import { useEffect, useRef, useState } from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, type UseFormSetError } from 'react-hook-form';
import { channelFormSchema, type ChannelFormValues, useUpdateChannel } from '@/entities/channel';
import { getApiIssues, hasApiStatus, isApiError } from '@/shared/api';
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
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      reset(initialValues);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, initialValues, reset]);

  const onSubmit = handleSubmit(
    async (values) => {
      if (update.isPending) return;
      try {
        await update.mutateAsync({ slug: workspaceSlug, channelId, data: values });
        // Update the form's default values to the values we just saved, so a later close/open
        // cycle never reverts to stale props captured by an old closure.
        reset(values);
        close();
      } catch (error) {
        if (hasApiStatus(error, 409)) {
          if (getValues('name').trim() === values.name) {
            setError(
              'name',
              { message: 'Это название уже занято — придумайте другое' },
              { shouldFocus: true },
            );
          }
          return;
        }
        if (!isApiError(error)) return;
        if (mapIssuesToFields(error, values, getValues, setError)) return;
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
        Настройки
      </Button>
      <Modal
        isShown={isOpen}
        onClose={close}
        title="Настройки канала"
        size="m"
        primaryAction={
          confirmArchive
            ? {
                label: 'Архивировать',
                palette: 'danger',
                onClick: () => {
                  void handleArchive();
                },
              }
            : {
                label: 'Сохранить',
                onClick: () => {
                  void onSubmit();
                },
              }
        }
        secondaryAction={
          confirmArchive
            ? {
                label: 'Отмена',
                onClick: () => {
                  setConfirmArchive(false);
                },
              }
            : {
                label: 'Закрыть',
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
              title="Нет права изменять канал"
              description="Право управления каналом могло измениться. Обновите страницу."
            />
          ) : update.isError ? (
            <Alert
              palette="danger"
              title="Не удалось сохранить настройки"
              description="Сервер ответил ошибкой. Попробуйте ещё раз чуть позже."
            />
          ) : null}

          {confirmArchive ? (
            <>
              <Typography as="p">
                После архивирования канал останется доступен для чтения, но отправка сообщений и
                изменение настроек будут запрещены. Восстановление из архива в этом интерфейсе
                недоступно.
              </Typography>
              <Alert
                palette="warning"
                title="Архивировать канал?"
                description="Действие нельзя отменить из этого окна."
              />
            </>
          ) : (
            <form
              id="channel-settings-form"
              onSubmit={onSubmit}
              noValidate
              className="flex flex-col gap-5"
            >
              <Field label="Название" error={errors.name?.message}>
                <Input {...register('name')} />
              </Field>
              <Field label="Описание" error={errors.description?.message}>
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
                Архивировать канал
              </Button>
            </form>
          )}
        </div>
      </Modal>
    </>
  );
}

/**
 * Maps `{ issues: [{ path, message }] }` from a 400 onto the matching fields.
 * An issue is about the value that was sent: when the user has changed the field during the
 * request, it is recognised but not shown. Returns false when the error carries no
 * recognisable field issues.
 */
function mapIssuesToFields(
  error: unknown,
  sent: ChannelFormValues,
  getValues: () => ChannelFormValues,
  setError: UseFormSetError<ChannelFormValues>,
): boolean {
  let recognised = false;
  for (const issue of getApiIssues(error)) {
    if (issue.path !== 'name' && issue.path !== 'description') continue;
    recognised = true;
    const current = getValues()[issue.path]?.trim();
    if (current === sent[issue.path]) setError(issue.path, { message: issue.message });
  }
  return recognised;
}
