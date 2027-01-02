'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type ReactElement, type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { type FieldError, useForm, useWatch } from 'react-hook-form';
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  type TaskResponse,
} from '@app/contracts';
import { type FormPress, isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn, ignoreHeldEnter } from '@/shared/lib';
import {
  Alert,
  Button,
  Conceal,
  Field,
  Input,
  Modal,
  Spinner,
  Textarea,
  useIsConcealed,
  WaitingNote,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { useCreateTask } from '../api/tasks';
import {
  createTaskAttempts,
  earlierTask,
  isSameNewTask,
  type TypedTaskFields,
} from '../model/create-attempts';
import {
  newTaskFormSchema,
  type NewTaskFormValues,
  type TaskValidationKey,
} from '../model/form-schema';

interface CreateTaskWindowProps {
  workspaceSlug: string;
  /** Names what the window is about: a request and its text are remembered under it. */
  attemptId: string;
  title: string;
  /** What the window opens with. */
  draft: NewTaskFormValues;
  sourceMessageId?: string;
  /** For the toasts after the window has closed: where the text is. */
  keptHint: string;
  isShown: boolean;
  onClose: () => void;
  /** Called for every task that exists, after the window has closed too. */
  onCreated?: (task: TaskResponse, projectKey: string) => void;
  /** Without it the task goes to the project of the draft. */
  projectSelect?: {
    /** No task can be created: the window says why in `notice`. */
    isBlocked: boolean;
    notice: ReactElement | null;
    render: (props: {
      value: string;
      onChange: (projectKey: string) => void;
      isDisabled: boolean;
    }) => ReactElement<{ id?: string }>;
  };
}

/**
 * The window that creates a task: from the task list (UL-275) and from a message (UL-283).
 *
 * Creating again after a lost answer makes no second task (UL-1022): `createTaskAttempts` keeps the
 * key of the request, and the text that went with it, until it is known what was created. The
 * request outlives the window: closed, it goes on, and a toast or the next opening tells what came
 * of it.
 *
 * From a message of a concealed page (UL-1128) it hides what it took from there, and creating waits.
 * What the person has changed stays in view.
 */
export function CreateTaskWindow({
  workspaceSlug,
  attemptId,
  title: windowTitle,
  draft,
  sourceMessageId,
  keptHint,
  isShown,
  onClose,
  onCreated,
  projectSelect,
}: CreateTaskWindowProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const router = useRouter();
  const createTask = useCreateTask(workspaceSlug);
  const attempt = createTaskAttempts.useAttempt(attemptId);
  createTaskAttempts.useShownForm(attemptId, isShown);
  const submitting = attempt?.sending ?? false;
  const failure = attempt?.failure ?? null;

  const initialValues = (): NewTaskFormValues => {
    const kept = createTaskAttempts.get(attemptId)?.content;
    return kept
      ? { title: kept.title, description: kept.description, projectKey: kept.projectKey }
      : draft;
  };
  const isConcealed = useIsConcealed();
  const isWaiting = isConcealed && sourceMessageId !== undefined;
  // Not by comparing the texts: a field that was cleared, or typed back, is the person's too.
  const initialTyped = (): TypedTaskFields =>
    createTaskAttempts.get(attemptId)?.content.typed ?? {};
  const [typed, setTyped] = useState(initialTyped);
  const noteTyped = (name: keyof NewTaskFormValues) => {
    setTyped((current) => (current[name] ? current : { ...current, [name]: true }));
  };
  const {
    register,
    handleSubmit,
    reset,
    setValue,
    control,
    formState: { errors },
  } = useForm<NewTaskFormValues>({
    resolver: zodResolver(newTaskFormSchema),
    defaultValues: initialValues(),
  });
  const [title, description, projectKey] = useWatch({
    control,
    name: ['title', 'description', 'projectKey'],
  });

  const unanswered = attempt?.unanswered ?? [];
  // Something other than these fields may have been created.
  const isEdited = unanswered.some(
    (sent) => !isSameNewTask({ title, description, projectKey }, sent),
  );

  const close = () => {
    createTaskAttempts.close(attemptId);
    reset(initialValues());
    setTyped(initialTyped());
    onClose();
  };

  // Created: the window that shows this request closes, also one opened after it had been sent.
  const wasSubmittingRef = useRef(false);
  useEffect(() => {
    const isCreated = wasSubmittingRef.current && attempt === undefined;
    wasSubmittingRef.current = submitting;
    if (!isCreated) return;
    reset(draft);
    setTyped({});
    if (isShown) onClose();
  }, [attempt, submitting, isShown, onClose, reset, draft]);

  const actionsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Sent with Enter in a low window: the buttons and the message may be below its edge.
    if (failure) actionsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [failure]);

  const openAction = (task: { key: string; projectKey: string }) => ({
    label: t('create.openTask'),
    onClick: () => {
      router.push(routes.task(workspaceSlug, task.projectKey, task.key));
    },
  });

  const reasonText = (error: unknown) =>
    isApiError(error) ? errorText(error) : tCommon('errors.network');

  const fieldsRef = useRef<HTMLDivElement>(null);
  const send = async (press: FormPress | null, values: NewTaskFormValues) => {
    const outcome = await createTaskAttempts.run(press, { ...values, typed }, (clientRequestId) =>
      createTask.mutateAsync({
        slug: workspaceSlug,
        key: values.projectKey,
        data: {
          title: values.title,
          description: values.description,
          sourceMessageId,
          clientRequestId,
        },
      }),
    );
    if (outcome === null) return;
    if (outcome.status === 'created') {
      const task = outcome.created;
      onCreated?.(task, values.projectKey);
      // In the task list the new row is the sign of it, unless the window was closed before.
      if (sourceMessageId !== undefined || !outcome.isShown) {
        toast({
          title: t('create.created', { key: task.key }),
          action: openAction({ key: task.key, projectKey: values.projectKey }),
        });
      }
      return;
    }
    if (outcome.isShown) return;
    switch (outcome.status) {
      case 'lost':
        toast({
          palette: 'warning',
          title: t('create.unclearTitle'),
          description: `${t('create.unclearClosed')} ${keptHint}`,
        });
        break;
      case 'keyUsed': {
        const task = earlierTask(outcome.error);
        toast({
          palette: 'warning',
          title: t('create.earlierTitle'),
          description: `${t('create.earlierClosed')} ${keptHint}`,
          action: task ? openAction(task) : undefined,
        });
        break;
      }
      case 'refused':
        toast({
          palette: 'danger',
          title: t('create.failed'),
          description: `${reasonText(outcome.error)} ${keptHint}`,
        });
    }
  };

  const onSubmit = (event: SyntheticEvent) => {
    if (isWaiting) {
      event.preventDefault();
      return;
    }
    // Now: after the validation the window may be another one.
    const press = createTaskAttempts.press(attemptId);
    void handleSubmit(
      (values) => send(press, values),
      (invalid) => {
        // The project is no input the form could focus: its error may be scrolled out of sight.
        if (invalid.projectKey && fieldsRef.current) fieldsRef.current.scrollTop = 0;
      },
    )(event);
  };

  // A refusal belongs to the project it came from: it says nothing about another one.
  const refusal =
    failure?.status === 'refused' && attempt?.content.projectKey === projectKey
      ? reasonText(failure.error)
      : undefined;
  const isKeyUsed = failure?.status === 'keyUsed';
  const earlier = isKeyUsed ? earlierTask(failure.error) : null;
  const messageTitle =
    refusal !== undefined
      ? t('create.failed')
      : unanswered.length > 0
        ? t('create.unclearTitle')
        : isKeyUsed
          ? t('create.earlierTitle')
          : undefined;

  const fieldError = (error: FieldError | undefined) => {
    if (!error?.message) return undefined;
    const key = error.message as TaskValidationKey;
    switch (key) {
      case 'titleTooLong':
        return t(`form.validation.${key}`, { max: TASK_TITLE_MAX_LENGTH });
      case 'descriptionTooLong':
        return t(`form.validation.${key}`, { max: TASK_DESCRIPTION_MAX_LENGTH });
      default:
        return t(`form.validation.${key}`);
    }
  };

  return (
    <Modal isShown={isShown} onClose={close} title={windowTitle} size="m">
      {/* One height for every state, so that no message or error moves the buttons (UL-836): a
          message takes its room from the fields, which then scroll. */}
      <form
        onSubmit={onSubmit}
        onKeyDown={ignoreHeldEnter}
        noValidate
        className={cn('flex flex-col gap-5', projectSelect ? 'h-[29rem]' : 'h-[22rem]')}
      >
        {/* The padding leaves room for the focus rings, which a scrolling box cuts off. */}
        <div
          ref={fieldsRef}
          className="-m-1 flex min-h-28 flex-auto shrink-[9999] flex-col gap-5 overflow-y-auto p-1"
        >
          {projectSelect ? (
            <>
              {projectSelect.notice}
              <Conceal isConcealed={isWaiting && !typed.projectKey}>
                <Field
                  label={<span className="visible">{t('fromMessage.project')}</span>}
                  error={fieldError(errors.projectKey)}
                >
                  {projectSelect.render({
                    value: projectKey,
                    onChange: (value) => {
                      noteTyped('projectKey');
                      setValue('projectKey', value, { shouldValidate: true });
                    },
                    isDisabled: submitting,
                  })}
                </Field>
              </Conceal>
            </>
          ) : null}
          <Conceal isConcealed={isWaiting && !typed.title}>
            <Field
              label={<span className="visible">{t('form.title')}</span>}
              error={fieldError(errors.title)}
            >
              <Input
                placeholder={t('create.titlePlaceholder')}
                autoFocus
                readOnly={submitting}
                {...register('title', {
                  onChange: () => {
                    noteTyped('title');
                  },
                })}
              />
            </Field>
          </Conceal>
          <Conceal isConcealed={isWaiting && !typed.description}>
            <Field
              label={<span className="visible">{t('form.description')}</span>}
              error={fieldError(errors.description)}
            >
              <Textarea
                placeholder={t('create.descriptionPlaceholder')}
                rows={7}
                readOnly={submitting}
                {...register('description', {
                  onChange: () => {
                    noteTyped('description');
                  },
                })}
              />
            </Field>
          </Conceal>
        </div>
        {messageTitle === undefined ? null : (
          // The fields give way first. A message too long for the rest scrolls by itself, so that it
          // does not push the buttons out; hence the tab stop.
          <div
            role="group"
            aria-label={messageTitle}
            tabIndex={0}
            className="min-h-0 shrink overflow-y-auto rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
          >
            {unanswered.length > 0 ? (
              // One place for both texts, as tall as the taller one: typing switches them. The key
              // makes a new region for each lost answer: the same text again would not be read out.
              <div key={unanswered.length} role="alert" className="grid grid-cols-1">
                {[false, true].map((isForEdited) => (
                  <Alert
                    key={String(isForEdited)}
                    palette={refusal === undefined ? 'warning' : 'danger'}
                    role={null}
                    title={messageTitle}
                    description={[
                      refusal,
                      t(isForEdited ? 'create.unclearEdited' : 'create.unclear'),
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    className={cn(
                      'col-start-1 row-start-1',
                      isForEdited !== isEdited && 'invisible',
                    )}
                  />
                ))}
              </div>
            ) : refusal !== undefined ? (
              <Alert palette="danger" title={messageTitle} description={refusal} />
            ) : (
              <Alert
                palette="warning"
                title={messageTitle}
                description={
                  earlier ? t('create.earlier', { key: earlier.key }) : t('create.earlierHidden')
                }
                action={
                  earlier
                    ? {
                        label: t('create.openEarlier', { key: earlier.key }),
                        // A new tab: the text typed here stays.
                        onClick: () => {
                          window.open(
                            routes.task(workspaceSlug, earlier.projectKey, earlier.key),
                            '_blank',
                            'noopener',
                          );
                        },
                      }
                    : undefined
                }
              />
            )}
          </div>
        )}
        {sourceMessageId === undefined ? null : (
          <WaitingNote isShown={isWaiting}>{t('create.waitsForPage')}</WaitingNote>
        )}
        <div ref={actionsRef} className="flex shrink-0 items-center justify-end gap-3 pt-1">
          {/* Not in the button: it would grow, and move Cancel. */}
          <div role="status" className="mr-auto">
            {submitting ? <Spinner aria-label={t('create.creating')} /> : null}
          </div>
          <Button type="button" variant="secondary" onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          {/* A closed window stays for its animation: a press in it must not make another task. */}
          <Button
            type="submit"
            disabled={!isShown || isWaiting || submitting || projectSelect?.isBlocked === true}
          >
            {t('create.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
