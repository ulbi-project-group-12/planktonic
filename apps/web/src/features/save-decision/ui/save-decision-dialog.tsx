'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type SyntheticEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useForm, useWatch, type FieldError } from 'react-hook-form';
import { DECISION_BODY_MAX_LENGTH, DECISION_TITLE_MAX_LENGTH } from '@app/contracts';
import { useSaveDecision } from '@/entities/decision';
import {
  type CreateFailure,
  type FormPress,
  hasApiStatus,
  isApiError,
  useApiErrorText,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { cn, ignoreHeldEnter } from '@/shared/lib';
import {
  Alert,
  Button,
  Conceal,
  Field,
  Input,
  Modal,
  Textarea,
  useIsConcealed,
  WaitingNote,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { decisionDraftFromMessage } from '../model/draft';
import {
  decisionFormSchema,
  type DecisionFormValues,
  type DecisionValidationKey,
} from '../model/form-schema';
import { useLostText } from '../model/lost-text';
import { isSameDecision, saveAttempts, type TypedFields } from '../model/save-attempts';

/** With large text a caption takes two lines on a narrow screen instead of leaving it. */
const WRAPS =
  'h-auto min-h-9 max-w-full shrink py-1 whitespace-normal desktop-s:h-auto desktop-s:min-h-10';

interface SaveDecisionDialogProps {
  workspaceSlug: string;
  /**
   * The key of the channel's project: a decision belongs to the project whose channel holds the
   * discussion. DMs and groups belong to no project, so the menu never offers this window there.
   */
  projectKey: string;
  /** The message the decision is saved from, or the root of its thread; its text prefills the form. */
  sourceMessage: { id: string; body: string };
  /** The decision refers to the whole thread of that message (UL-378). */
  isThread?: boolean;
  /** The project's name when the channel is private: the form says who will read the text. */
  shownTo?: string | null;
  isShown: boolean;
  onClose: () => void;
}

/** The save was refused for good: the source or the project is closed to the person, or is gone. */
function isSourceRefused({ status, error }: Pick<CreateFailure, 'status' | 'error'>): boolean {
  return status === 'refused' && (hasApiStatus(error, 403) || hasApiStatus(error, 404));
}

/**
 * The fields the person changed, and never an untouched one: that is the message, and they may not
 * read its channel any more.
 */
function typedText(fields: DecisionFormValues, prefill: DecisionFormValues): string {
  return (['title', 'body'] as const)
    .filter((name) => fields[name].trim() !== prefill[name].trim())
    .map((name) => fields[name].trim())
    .filter((text) => text !== '')
    .join('\n\n');
}

/**
 * The «save as decision» window (UL-377). The reader stays in the channel: success is a toast
 * with a link to the project's decisions tab, not a navigation.
 *
 * Saving again after a lost answer makes no second decision (UL-1037): `saveAttempts` keeps the key
 * of the save, and the text that went with it, until it is known what was stored.
 *
 * Over a concealed page (UL-1128) the text taken from the message is hidden too, and the save waits.
 * What the person has changed stays in view.
 */
export function SaveDecisionDialog({
  workspaceSlug,
  projectKey,
  sourceMessage,
  isThread = false,
  shownTo = null,
  isShown,
  onClose,
}: SaveDecisionDialogProps) {
  const t = useTranslations('project.decisions');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const router = useRouter();
  const saveDecision = useSaveDecision(workspaceSlug);
  // A message and its thread are two sources with one id: each has its own unfinished save.
  const attemptId = isThread ? `thread:${sourceMessage.id}` : sourceMessage.id;
  // The save outlives this window: closed, it goes on, and the next opening shows what came of it.
  const attempt = saveAttempts.useAttempt(attemptId);
  saveAttempts.useShownForm(attemptId, isShown);
  const submitting = attempt?.sending ?? false;
  const failure = attempt?.failure ?? null;

  const initialValues = (): DecisionFormValues => {
    const kept = saveAttempts.get(attemptId)?.content;
    return kept
      ? { title: kept.title, body: kept.body }
      : decisionDraftFromMessage(sourceMessage.body);
  };
  const initialPrefill = () =>
    saveAttempts.get(attemptId)?.content.prefill ?? decisionDraftFromMessage(sourceMessage.body);
  const prefillRef = useRef(initialPrefill());
  const isWaiting = useIsConcealed();
  // Not by comparing the texts: a field that was cleared, or typed back, is the person's too.
  const initialTyped = (): TypedFields => saveAttempts.get(attemptId)?.content.typed ?? {};
  const [typed, setTyped] = useState(initialTyped);
  const noteTyped = (name: keyof DecisionFormValues) => ({
    onChange: () => {
      setTyped((current) => (current[name] ? current : { ...current, [name]: true }));
    },
  });
  const { register, handleSubmit, reset, control, getValues, formState } =
    useForm<DecisionFormValues>({
      resolver: zodResolver(decisionFormSchema),
      defaultValues: initialValues(),
    });
  const { errors } = formState;
  const [title, body] = useWatch({ control, name: ['title', 'body'] });

  const unanswered = attempt?.unanswered ?? [];
  // Something other than these fields may be stored.
  const isEdited = unanswered.some((sent) => !isSameDecision({ title, body }, sent));

  const lostText = useLostText(attemptId, isShown, () =>
    typedText(getValues(), prefillRef.current),
  );

  const close = () => {
    lostText.noteClosed();
    saveAttempts.close(attemptId);
    reset(initialValues());
    prefillRef.current = initialPrefill();
    setTyped(initialTyped());
    onClose();
  };

  const { noteClosed } = lostText;
  // Saved, or a thread refused: the window that shows this save closes, also one opened after the save had been sent.
  const wasSubmittingRef = useRef(false);
  useEffect(() => {
    const wasSubmitting = wasSubmittingRef.current;
    wasSubmittingRef.current = submitting;
    if (!wasSubmitting || submitting) return;
    // A thread may not be read any more, and its text not stay on screen. `send` offers what was typed.
    const isThreadRefused = isThread && failure !== null && isSourceRefused(failure);
    if (attempt !== undefined && !isThreadRefused) return;
    noteClosed();
    if (isThreadRefused) saveAttempts.close(attemptId);
    const draft = decisionDraftFromMessage(sourceMessage.body);
    reset(draft);
    prefillRef.current = draft;
    setTyped({});
    if (isShown) onClose();
  }, [
    attempt,
    attemptId,
    failure,
    isThread,
    submitting,
    isShown,
    onClose,
    reset,
    sourceMessage.body,
    noteClosed,
  ]);

  // A message must not move the buttons (UL-836): from the first save on the form keeps its height,
  // and the message takes its room from the fields, which then scroll.
  const [formHeight, setFormHeight] = useState<number>();
  const formRef = useRef<HTMLFormElement | null>(null);
  const setForm = useCallback(
    (form: HTMLFormElement | null) => {
      formRef.current = form;
      // Opened while an earlier window's save is still under way.
      if (form && saveAttempts.get(attemptId)?.sending) setFormHeight(form.offsetHeight);
    },
    [attemptId],
  );
  const actionsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Sent with Enter on a phone: the buttons and the message may be below the edge of the window.
    if (failure) actionsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [failure]);

  const source = isThread ? 'thread' : 'message';
  const send = async (press: FormPress | null, values: DecisionFormValues) => {
    // Not the rectangle: the opening animation scales it.
    setFormHeight((height) => height ?? formRef.current?.offsetHeight);
    const prefill = prefillRef.current;
    const outcome = await saveAttempts.run(
      press,
      { ...values, prefill, typed },
      (clientRequestId) =>
        saveDecision.mutateAsync({
          slug: workspaceSlug,
          key: projectKey,
          data: {
            ...values,
            ...(isThread
              ? { sourceThreadRootId: sourceMessage.id }
              : { sourceMessageId: sourceMessage.id }),
            clientRequestId,
          },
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
    // The discussion cannot be opened again: the text is offered here, not "kept there".
    const isRefused = isSourceRefused(outcome);
    // The window shows the failure itself, but the one of a refused thread closes.
    if (outcome.isShown && !(isThread && isRefused)) return;
    if (lostText.isWindowTaken() || isRefused) {
      lostText.offer(typedText(values, prefill), {
        ...(outcome.status === 'refused'
          ? {
              palette: 'danger',
              title: t('save.failed'),
              description: reasonText(outcome.error),
            }
          : {
              palette: 'warning',
              title: t(outcome.status === 'lost' ? 'save.unclearTitle' : 'save.earlierSavedTitle'),
            }),
      });
      return;
    }
    switch (outcome.status) {
      case 'lost':
        toast({
          palette: 'warning',
          title: t('save.unclearTitle'),
          description: t('save.unclearClosed', { source }),
        });
        break;
      case 'keyUsed':
        toast({
          palette: 'warning',
          title: t('save.earlierSavedTitle'),
          description: t('save.earlierSavedClosed', { source }),
        });
        break;
      case 'refused':
        toast({
          palette: 'danger',
          title: t('save.failed'),
          description: t('save.failedClosed', { source, reason: reasonText(outcome.error) }),
        });
    }
  };

  const onSubmit = (event: SyntheticEvent) => {
    if (isWaiting) {
      event.preventDefault();
      return;
    }
    // Now: after the validation the window may be another one.
    const press = saveAttempts.press(attemptId);
    void handleSubmit((values) => send(press, values))(event);
  };

  const bodyHint =
    shownTo === null
      ? t('form.bodyHint')
      : `${t('form.bodyHint')} ${t('form.privateHint', { project: shownTo })}`;

  const reasonText = (error: unknown) =>
    isApiError(error) ? errorText(error) : tCommon('errors.network');

  const refusal = failure?.status === 'refused' ? reasonText(failure.error) : undefined;

  const messageTitle =
    refusal !== undefined
      ? t('save.failed')
      : unanswered.length > 0
        ? t('save.unclearTitle')
        : failure?.status === 'keyUsed'
          ? t('save.earlierSavedTitle')
          : undefined;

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
      <form
        ref={setForm}
        onSubmit={onSubmit}
        onKeyDown={ignoreHeldEnter}
        noValidate
        style={{ height: formHeight }}
        className="flex flex-col gap-5"
      >
        {/* The padding leaves room for the focus rings, which a scrolling box cuts off. */}
        <div className="-m-1 flex min-h-28 flex-auto shrink-[9999] flex-col gap-5 overflow-y-auto p-1">
          <Conceal isConcealed={isWaiting && !typed.title}>
            <Field
              label={<span className="visible">{t('form.title')}</span>}
              error={fieldError(errors.title)}
            >
              <Input
                placeholder={t('form.titlePlaceholder')}
                autoFocus
                readOnly={submitting}
                {...register('title', noteTyped('title'))}
              />
            </Field>
          </Conceal>
          <Conceal isConcealed={isWaiting && !typed.body}>
            <Field
              label={<span className="visible">{t('form.body')}</span>}
              hint={bodyHint}
              error={fieldError(errors.body)}
            >
              <Textarea
                placeholder={t('form.bodyPlaceholder')}
                rows={6}
                readOnly={submitting}
                {...register('body', noteTyped('body'))}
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
                    description={[refusal, t(isForEdited ? 'save.unclearEdited' : 'save.unclear')]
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
            ) : failure?.status === 'keyUsed' ? (
              <Alert palette="warning" title={messageTitle} description={t('save.earlierSaved')} />
            ) : null}
          </div>
        )}
        <WaitingNote isShown={isWaiting}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
        <div ref={actionsRef} className="flex flex-wrap justify-end gap-3 pt-1">
          <Button type="button" variant="secondary" className={WRAPS} onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          {/* A closed window stays for its animation: a press in it must not save another decision. */}
          <Button
            type="submit"
            className={WRAPS}
            loading={submitting}
            disabled={!isShown || isWaiting}
          >
            {t('save.submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
