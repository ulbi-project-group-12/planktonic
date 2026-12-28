'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';
import { useForm, useWatch, type FieldError } from 'react-hook-form';
import { DECISION_BODY_MAX_LENGTH, DECISION_TITLE_MAX_LENGTH } from '@app/contracts';
import { useSaveDecision } from '@/entities/decision';
import { isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn, MOVED_PRESS_GUARD_MS } from '@/shared/lib';
import { Alert, Button, Field, Input, Modal, Textarea } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { decisionDraftFromMessage } from '../model/draft';
import {
  decisionFormSchema,
  type DecisionFormValues,
  type DecisionValidationKey,
} from '../model/form-schema';
import { isSameDecision, saveAttempts } from '../model/save-attempts';

interface SaveDecisionDialogProps {
  workspaceSlug: string;
  /**
   * The key of the channel's project: a decision belongs to the project whose channel holds the
   * discussion. DMs and groups belong to no project, so the menu never offers this window there.
   */
  projectKey: string;
  /** The message the decision is saved from; its text prefills the form. */
  sourceMessage: { id: string; body: string };
  isShown: boolean;
  onClose: () => void;
}

/**
 * The «save as decision» window (UL-377). The reader stays in the channel: success is a toast
 * with a link to the project's decisions tab, not a navigation.
 *
 * Saving again after a lost answer makes no second decision (UL-1037): `saveAttempts` keeps the key
 * of the save, and the text that went with it, until it is known what was stored.
 */
export function SaveDecisionDialog({
  workspaceSlug,
  projectKey,
  sourceMessage,
  isShown,
  onClose,
}: SaveDecisionDialogProps) {
  const t = useTranslations('project.decisions');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const router = useRouter();
  const saveDecision = useSaveDecision(workspaceSlug);
  // The save outlives this window: closed, it goes on, and the next opening shows what came of it.
  const attempt = saveAttempts.useAttempt(sourceMessage.id);
  saveAttempts.useShownForm(sourceMessage.id, isShown);
  const submitting = attempt?.sending ?? false;
  const failure = attempt?.failure ?? null;

  const initialValues = () =>
    saveAttempts.get(sourceMessage.id)?.content ?? decisionDraftFromMessage(sourceMessage.body);
  const {
    register,
    handleSubmit,
    reset,
    control,
    formState: { errors },
  } = useForm<DecisionFormValues>({
    resolver: zodResolver(decisionFormSchema),
    defaultValues: initialValues(),
  });
  const [title, body] = useWatch({ control, name: ['title', 'body'] });

  const unanswered = attempt?.unanswered ?? [];
  const isInDoubt = !submitting && unanswered.length > 0;
  // Something other than these fields may be stored.
  const isEdited = unanswered.some((sent) => !isSameDecision({ title, body }, sent));

  const close = () => {
    saveAttempts.close(sourceMessage.id);
    reset(initialValues());
    onClose();
  };

  // Saved: the window that shows this save closes, also one opened after the save had been sent.
  const wasSubmittingRef = useRef(false);
  useEffect(() => {
    const isSaved = wasSubmittingRef.current && attempt === undefined;
    wasSubmittingRef.current = submitting;
    if (!isSaved) return;
    reset(decisionDraftFromMessage(sourceMessage.body));
    if (isShown) onClose();
  }, [attempt, submitting, isShown, onClose, reset, sourceMessage.body]);

  const keyUsedAtRef = useRef(Number.NEGATIVE_INFINITY);

  const onSubmit = handleSubmit(async (values) => {
    // From now on a press saves a second decision: not the second press of a double click.
    if (performance.now() - keyUsedAtRef.current < MOVED_PRESS_GUARD_MS) return;
    const outcome = await saveAttempts.run(sourceMessage.id, values, (clientRequestId) =>
      saveDecision.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        data: { ...values, sourceMessageId: sourceMessage.id, clientRequestId },
      }),
    );
    if (outcome === null) return;
    if (outcome.status === 'created') {
      // The decision exists whatever happened to the window: the toast is the sign of it even
      // when the user closed the window while the request was in flight.
      toast({
        title: t('save.saved'),
        action: {
          label: t('save.openDecisions'),
          onClick: () => {
            router.push(routes.projectDecisions(workspaceSlug, projectKey));
          },
        },
      });
      return;
    }
    if (outcome.status === 'keyUsed') keyUsedAtRef.current = performance.now();
    if (outcome.isShown) return;
    switch (outcome.status) {
      case 'lost':
        toast({
          palette: 'warning',
          title: t('save.unclearTitle'),
          description: t('save.unclearClosed'),
        });
        break;
      case 'keyUsed':
        toast({
          palette: 'warning',
          title: t('save.earlierSavedTitle'),
          description: t('save.earlierSavedClosed'),
        });
        break;
      case 'refused':
        toast({
          palette: 'danger',
          title: t('save.failed'),
          description: t('save.failedClosed', { reason: reasonText(outcome.error) }),
        });
    }
  });

  const reasonText = (error: unknown) =>
    isApiError(error) ? errorText(error) : tCommon('errors.network');

  const fieldError = (error: FieldError | undefined) => {
    if (!error?.message) return undefined;
    switch (error.message as DecisionValidationKey) {
      case 'titleRequired':
        return t('form.validation.titleRequired');
      case 'titleTooLong':
        return t('form.validation.titleTooLong', { max: DECISION_TITLE_MAX_LENGTH });
      case 'bodyRequired':
        return t('form.validation.bodyRequired');
      case 'bodyTooLong':
        return t('form.validation.bodyTooLong', { max: DECISION_BODY_MAX_LENGTH });
      default:
        return error.message;
    }
  };

  return (
    <Modal isShown={isShown} onClose={close} title={t('save.title')} size="m">
      {failure?.status === 'refused' ? (
        <Alert
          palette="danger"
          title={t('save.failed')}
          description={reasonText(failure.error)}
          className="mb-4"
        />
      ) : null}
      {failure?.status === 'keyUsed' ? (
        <Alert
          palette="warning"
          role="alert"
          title={t('save.earlierSavedTitle')}
          description={t('save.earlierSaved')}
          className="mb-4"
        />
      ) : null}
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
        <Field label={t('form.title')} error={fieldError(errors.title)}>
          <Input
            placeholder={t('form.titlePlaceholder')}
            autoFocus
            readOnly={submitting}
            {...register('title')}
          />
        </Field>
        <Field label={t('form.body')} hint={t('form.bodyHint')} error={fieldError(errors.body)}>
          <Textarea
            placeholder={t('form.bodyPlaceholder')}
            rows={6}
            readOnly={submitting}
            {...register('body')}
          />
        </Field>
        {/* One place for both texts, as tall as the taller one: typing switches them, and the
            fields and the buttons stay where they are. */}
        {isInDoubt ? (
          <div role="alert" className="grid grid-cols-1">
            <Alert
              palette="warning"
              role={null}
              title={t('save.unclearTitle')}
              description={t('save.unclear')}
              className={cn('col-start-1 row-start-1', isEdited && 'invisible')}
            />
            <Alert
              palette="warning"
              role={null}
              title={t('save.unclearTitle')}
              description={t('save.unclearEdited')}
              className={cn('col-start-1 row-start-1', !isEdited && 'invisible')}
            />
          </div>
        ) : null}
        <div className="flex justify-end gap-3 pt-1">
          <Button type="button" variant="secondary" onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          <Button type="submit" loading={submitting}>
            {t('save.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
