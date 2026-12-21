'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { type FieldError, useForm } from 'react-hook-form';
import {
  DECISION_BODY_MAX_LENGTH,
  DECISION_SUPERSEDE_REASON_MAX_LENGTH,
  DECISION_TITLE_MAX_LENGTH,
  type SupersedeDecisionRequest,
  SupersedeDecisionRequestSchema,
} from '@app/contracts';
import { getSessionStamp, useSupersedeDecision } from '@/entities/decision';
import { hasApiStatus, isApiError, useApiErrorText } from '@/shared/api';
import { Alert, Button, Field, Input, Modal, Textarea, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';

interface SupersedeDecisionDialogProps {
  workspaceSlug: string;
  projectKey: string;
  /** The decision to replace, as it was when the window opened; its text prefills the form. */
  decision: { id: string; title: string; body: string };
  onClose: () => void;
}

/**
 * The «replace decision» window (UL-379), open while it is mounted. Render it outside the list:
 * the list is read again after a refusal, and the typed text must outlive the row it came from.
 */
export function SupersedeDecisionDialog({
  workspaceSlug,
  projectKey,
  decision,
  onClose,
}: SupersedeDecisionDialogProps) {
  const t = useTranslations('project.decisions');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const supersede = useSupersedeDecision(workspaceSlug, projectKey);
  const [submitError, setSubmitError] = useState<{ text: string; conflict: boolean }>();
  const [submitting, setSubmitting] = useState(false);
  // State is not enough against a double click: both clicks may read it before it is set.
  const inFlightRef = useRef(false);

  // On a phone the refusal pushes itself and the buttons below the edge of the window.
  const actionsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (submitError) actionsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [submitError]);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<SupersedeDecisionRequest>({
    resolver: zodResolver(SupersedeDecisionRequestSchema),
    defaultValues: { title: decision.title, body: decision.body, reason: '' },
  });

  // Not while the request is under way: a refusal would then find the text already gone.
  const close = () => {
    if (!inFlightRef.current) onClose();
  };

  const onSubmit = handleSubmit(async (data) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setSubmitting(true);
    setSubmitError(undefined);
    const session = getSessionStamp();
    try {
      await supersede.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        decisionId: decision.id,
        data,
      });
      if (session !== getSessionStamp()) return;
      toast({ title: t('replace.saved') });
      onClose();
    } catch (error) {
      if (session !== getSessionStamp()) return;
      setSubmitError({
        text: isApiError(error) ? errorText(error) : tCommon('errors.network'),
        conflict: hasApiStatus(error, 409),
      });
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  });

  /** The contract's own issue (`too_small`, `too_big`, or the null character) in words. */
  const fieldError = (error: FieldError | undefined, required: string, tooLong: string) => {
    if (!error) return undefined;
    if (error.type === 'too_small') return required;
    if (error.type === 'too_big') return tooLong;
    return errorText({ code: 'validation.null_character' });
  };

  return (
    <Modal isShown onClose={close} title={t('replace.title')} size="m">
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
        <Typography as="p" size="caption" color="text-secondary" className="wrap-anywhere">
          {t('replace.intro', { title: decision.title })}
        </Typography>
        <Field
          label={t('form.title')}
          required
          error={fieldError(
            errors.title,
            t('form.validation.titleRequired'),
            t('form.validation.titleTooLong', { max: DECISION_TITLE_MAX_LENGTH }),
          )}
        >
          <Input placeholder={t('form.titlePlaceholder')} autoFocus {...register('title')} />
        </Field>
        <Field
          label={t('form.body')}
          required
          hint={t('form.bodyHint')}
          error={fieldError(
            errors.body,
            t('form.validation.bodyRequired'),
            t('form.validation.bodyTooLong', { max: DECISION_BODY_MAX_LENGTH }),
          )}
        >
          <Textarea placeholder={t('form.bodyPlaceholder')} rows={6} {...register('body')} />
        </Field>
        <Field
          label={t('replace.reason')}
          required
          error={fieldError(
            errors.reason,
            t('replace.validation.reasonRequired'),
            t('replace.validation.reasonTooLong', { max: DECISION_SUPERSEDE_REASON_MAX_LENGTH }),
          )}
        >
          <Textarea placeholder={t('replace.reasonPlaceholder')} rows={3} {...register('reason')} />
        </Field>
        {submitError ? (
          <Alert
            role="alert"
            palette="danger"
            title={t('replace.failed')}
            description={
              submitError.conflict
                ? `${submitError.text} ${t('replace.conflictHint')}`
                : submitError.text
            }
          />
        ) : null}
        <div ref={actionsRef} className="flex justify-end gap-3 pt-1">
          <Button type="button" variant="secondary" disabled={submitting} onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          <Button type="submit" loading={submitting}>
            {t('replace.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
