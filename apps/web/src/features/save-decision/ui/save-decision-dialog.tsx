'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useForm, type FieldError } from 'react-hook-form';
import { DECISION_BODY_MAX_LENGTH, DECISION_TITLE_MAX_LENGTH } from '@app/contracts';
import { useSaveDecision } from '@/entities/decision';
import { getSessionStamp, isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Field, Input, Modal, Textarea } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { decisionDraftFromMessage } from '../model/draft';
import {
  decisionFormSchema,
  type DecisionFormValues,
  type DecisionValidationKey,
} from '../model/form-schema';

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
  const [submitError, setSubmitError] = useState<string>();
  // A request belongs to the opening that sent it: once that opening is closed (or the window
  // unmounted by a channel switch), its late answer must not close or annotate the next one.
  const openingRef = useRef(0);
  const [submitting, setSubmitting] = useState(false);
  useEffect(
    () => () => {
      openingRef.current += 1;
    },
    [],
  );

  const draft = decisionDraftFromMessage(sourceMessage.body);
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<DecisionFormValues>({
    resolver: zodResolver(decisionFormSchema),
    defaultValues: draft,
  });

  const close = () => {
    openingRef.current += 1;
    setSubmitting(false);
    reset(decisionDraftFromMessage(sourceMessage.body));
    setSubmitError(undefined);
    onClose();
  };

  const onSubmit = handleSubmit(async (values) => {
    const current = openingRef.current;
    if (submitting) return;
    setSubmitting(true);
    setSubmitError(undefined);
    const session = getSessionStamp();
    try {
      await saveDecision.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        data: { title: values.title, body: values.body, sourceMessageId: sourceMessage.id },
      });
      // The decision exists whatever happened to the window: the toast is the sign of it even
      // when the user closed the window while the request was in flight. Not after a sign-out.
      if (session !== getSessionStamp()) return;
      toast({
        title: t('save.saved'),
        action: {
          label: t('save.openDecisions'),
          onClick: () => {
            router.push(routes.projectDecisions(workspaceSlug, projectKey));
          },
        },
      });
      if (openingRef.current !== current) return;
      close();
    } catch (error) {
      if (openingRef.current !== current) return;
      setSubmitError(isApiError(error) ? errorText(error) : tCommon('errors.network'));
      setSubmitting(false);
    }
  });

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
      {submitError ? (
        <Alert
          palette="danger"
          title={t('save.failed')}
          description={submitError}
          className="mb-4"
        />
      ) : null}
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
        <Field label={t('form.title')} error={fieldError(errors.title)}>
          <Input placeholder={t('form.titlePlaceholder')} autoFocus {...register('title')} />
        </Field>
        <Field label={t('form.body')} hint={t('form.bodyHint')} error={fieldError(errors.body)}>
          <Textarea placeholder={t('form.bodyPlaceholder')} rows={6} {...register('body')} />
        </Field>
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
