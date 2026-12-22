'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useForm, type FieldError } from 'react-hook-form';
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  type MessageTask,
} from '@app/contracts';
import { useProjects } from '@/entities/project';
import { useCreateTaskInProject } from '@/entities/task';
import { getSessionStamp, isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Field, Input, Modal, Select, Textarea } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  taskFromMessageFormSchema,
  type TaskFromMessageFormValues,
  type TaskFromMessageValidationKey,
} from '../model/form-schema';
import { taskDraftFromMessage } from '../model/source-text';

interface CreateTaskFromMessageDialogProps {
  workspaceSlug: string;
  /** The message the task is created from; its text prefills the form. */
  sourceMessage: { id: string; body: string };
  /**
   * The key of the channel's project, `null` for a DM or a group: the selector then opens
   * without a prefill and the project is one more deliberate choice.
   */
  channelProjectKey: string | null;
  isShown: boolean;
  onClose: () => void;
  /**
   * Called with the plaque data once the task exists (UL-284) — even when the dialog was closed
   * while the request was in flight, exactly like the toast: the feed cache can then show the
   * plaque at once instead of after a reload.
   */
  onCreated?: (task: MessageTask) => void;
}

/**
 * The «create task from message» window (UL-283). The project selector is limited to projects
 * where the user may create tasks (`canCreateChannel` marks project membership, the same
 * population `project.task.write` accepts), so a submitted project never turns into a 403 on
 * purpose; a membership change after the page loaded still surfaces as the server error.
 * The reader stays in the channel: success is a toast with the task link, not a navigation.
 */
export function CreateTaskFromMessageDialog({
  workspaceSlug,
  sourceMessage,
  channelProjectKey,
  isShown,
  onClose,
  onCreated,
}: CreateTaskFromMessageDialogProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const router = useRouter();
  const projects = useProjects(workspaceSlug);
  const createTask = useCreateTaskInProject(workspaceSlug);
  const [submitError, setSubmitError] = useState<string>();
  // Every close starts a new opening of the dialog. A request belongs to the opening that sent
  // it: once that opening is closed, its late answer must not close or annotate the next one.
  const openingRef = useRef(0);
  const [opening, setOpening] = useState(0);
  const inFlightRef = useRef<number | null>(null);
  const [submittingOpening, setSubmittingOpening] = useState<number | null>(null);
  // The dialog can die without close(): the channel switch resets taskSource and unmounts it.
  // Without this cleanup the opening stays "current" for a request already in flight, and its
  // late answer would run the stale close() — onClose nulls taskSource in the still-mounted
  // ChannelMessages and shuts the dialog the user has opened in the other channel since.
  useEffect(
    () => () => {
      openingRef.current += 1;
    },
    [],
  );

  const writableProjects = (projects.data ?? []).filter((project) => project.canCreateChannel);
  const draft = taskDraftFromMessage(sourceMessage.body);
  const {
    register,
    handleSubmit,
    reset,
    setValue,
    watch,
    formState: { errors },
  } = useForm<TaskFromMessageFormValues>({
    resolver: zodResolver(taskFromMessageFormSchema),
    defaultValues: {
      title: draft.title,
      description: draft.description,
      projectKey: channelProjectKey ?? '',
    },
  });
  const projectKey = watch('projectKey');

  const close = () => {
    openingRef.current += 1;
    setOpening(openingRef.current);
    const fresh = taskDraftFromMessage(sourceMessage.body);
    reset({
      title: fresh.title,
      description: fresh.description,
      projectKey: channelProjectKey ?? '',
    });
    setSubmitError(undefined);
    onClose();
  };

  const onSubmit = handleSubmit(async (values) => {
    const current = openingRef.current;
    if (inFlightRef.current === current) return;
    inFlightRef.current = current;
    setSubmittingOpening(current);
    setSubmitError(undefined);
    const session = getSessionStamp();
    try {
      const task = await createTask.mutateAsync({
        slug: workspaceSlug,
        key: values.projectKey,
        data: {
          title: values.title,
          description: values.description ?? '',
          sourceMessageId: sourceMessage.id,
        },
      });
      // The task exists by now whatever happened to the dialog: if the user closed it while the
      // request was in flight, the toast is the only sign of the created task — and it carries
      // the link. Only closing is limited to the opening that sent the request, so a late answer
      // never shuts the dialog the user opened since. After a sign-out there is nobody to tell.
      if (session !== getSessionStamp()) return;
      onCreated?.({
        key: task.key,
        projectKey: values.projectKey,
        title: task.title,
        status: task.status,
      });
      toast({
        title: t('fromMessage.created', { key: task.key }),
        action: {
          label: t('fromMessage.openTask'),
          onClick: () => {
            router.push(routes.task(workspaceSlug, values.projectKey, task.key));
          },
        },
      });
      if (openingRef.current !== current) return;
      close();
    } catch (error) {
      if (openingRef.current !== current) return;
      setSubmitError(isApiError(error) ? errorText(error) : tCommon('errors.network'));
    } finally {
      if (inFlightRef.current === current) inFlightRef.current = null;
      setSubmittingOpening((submitting) => (submitting === current ? null : submitting));
    }
  });

  const fieldError = (error: FieldError | undefined) => {
    if (!error?.message) return undefined;
    if (error.type === 'server') return error.message;
    const key = error.message;
    switch (key) {
      case 'titleTooLong':
        return t(`form.validation.titleTooLong`, { max: TASK_TITLE_MAX_LENGTH });
      case 'descriptionTooLong':
        return t(`form.validation.descriptionTooLong`, { max: TASK_DESCRIPTION_MAX_LENGTH });
      case 'titleRequired':
        return t('form.validation.titleRequired');
      case 'projectRequired' satisfies TaskFromMessageValidationKey:
        return t('fromMessage.projectRequired');
      default:
        return error.message;
    }
  };

  return (
    <Modal isShown={isShown} onClose={close} title={t('fromMessage.title')} size="m">
      {submitError ? (
        <Alert
          palette="danger"
          title={t('fromMessage.failed')}
          description={submitError}
          className="mb-4"
        />
      ) : null}
      {projects.isError ? (
        <Alert
          palette="danger"
          title={t('fromMessage.projectsFailed')}
          description={
            isApiError(projects.error) ? errorText(projects.error) : tCommon('errors.network')
          }
          className="mb-4"
        />
      ) : null}
      {projects.isSuccess && writableProjects.length === 0 ? (
        <Alert palette="info" title={t('fromMessage.noProjects')} className="mb-4" />
      ) : null}
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
        <Field label={t('fromMessage.project')} error={fieldError(errors.projectKey)}>
          <Select
            id="create-task-from-message-project"
            aria-label={t('fromMessage.project')}
            options={writableProjects.map((project) => ({
              value: project.key,
              label: `${project.key} — ${project.name}`,
            }))}
            value={projectKey ? [projectKey] : []}
            onValueChange={(value) => {
              setValue('projectKey', value[0] ?? '', { shouldValidate: true });
              // A server refusal (task.write_forbidden) belongs to the project it came from:
              // once the user picks another one, the stale alert answers a question nobody asked.
              setSubmitError(undefined);
            }}
            placeholder={
              projects.isPending
                ? t('fromMessage.loadingProjects')
                : t('fromMessage.projectPlaceholder')
            }
            disabled={projects.isPending || writableProjects.length === 0}
            aria-invalid={errors.projectKey !== undefined}
          />
        </Field>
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
          <Button
            type="submit"
            loading={submittingOpening === opening}
            disabled={writableProjects.length === 0}
          >
            {t('create.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
