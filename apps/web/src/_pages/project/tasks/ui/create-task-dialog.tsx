'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';
import { useForm, type FieldError } from 'react-hook-form';
import { TASK_DESCRIPTION_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from '@app/contracts';
import { useCreateTask } from '../model/tasks';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input, Modal, Textarea } from '@/shared/ui';
import { taskFormSchema, type TaskFormValues, type TaskValidationKey } from '../model/form-schema';

interface CreateTaskDialogProps {
  workspaceSlug: string;
  projectKey: string;
  isShown: boolean;
  onClose: () => void;
}

/**
 * The create-task window of the project task list (UL-275). The project itself decides who may
 * open it; a 403 here means the membership changed after the page loaded. The server remains
 * authoritative either way.
 */
export function CreateTaskDialog({
  workspaceSlug,
  projectKey,
  isShown,
  onClose,
}: CreateTaskDialogProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const createTask = useCreateTask(workspaceSlug, projectKey);
  const [submitError, setSubmitError] = useState<string>();
  const inFlightRef = useRef(false);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<TaskFormValues>({
    resolver: zodResolver(taskFormSchema),
    defaultValues: { title: '', description: '' },
  });

  const close = () => {
    reset({ title: '', description: '' });
    setSubmitError(undefined);
    onClose();
  };

  const onSubmit = handleSubmit(async (values) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setSubmitError(undefined);
    try {
      await createTask.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        data: { title: values.title, description: values.description ?? '' },
      });
      close();
    } catch (error) {
      if (isApiError(error)) {
        setSubmitError(errorText(error));
      } else {
        setSubmitError(tCommon('errors.network'));
      }
    } finally {
      inFlightRef.current = false;
    }
  });

  const fieldError = (error: FieldError | undefined) => {
    if (!error?.message) return undefined;
    if (error.type === 'server') return error.message;
    const key = error.message as TaskValidationKey;
    switch (key) {
      case 'titleTooLong':
        return t(`form.validation.${key}`, { max: TASK_TITLE_MAX_LENGTH });
      case 'descriptionTooLong':
        return t(`form.validation.${key}`, { max: TASK_DESCRIPTION_MAX_LENGTH });
      case 'titleRequired':
        return t(`form.validation.${key}`);
      default:
        return error.message;
    }
  };

  return (
    <Modal isShown={isShown} onClose={close} title={t('create.title')} size="m">
      {submitError ? (
        <Alert
          palette="danger"
          title={t('create.failed')}
          description={submitError}
          className="mb-4"
        />
      ) : null}
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
        <Field label={t('form.title')} error={fieldError(errors.title)}>
          <Input placeholder={t('create.titlePlaceholder')} autoFocus {...register('title')} />
        </Field>
        <Field label={t('form.description')} error={fieldError(errors.description)}>
          <Textarea
            placeholder={t('create.descriptionPlaceholder')}
            rows={4}
            {...register('description')}
          />
        </Field>
        <div className="flex justify-end gap-3 pt-1">
          <Button type="button" variant="secondary" onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          <Button type="submit" loading={createTask.isPending}>
            {t('create.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
