'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useFormatter, useTranslations } from 'next-intl';
import { type SyntheticEvent, useEffect, useId, useRef, useState } from 'react';
import type { WorkspaceAiSettingsResponse } from '@app/contracts';
import {
  getApiErrorCode,
  getApiIssues,
  getSessionStamp,
  getWorkspaceAiSettingsGetQueryKey,
  getWorkspaceGetBySlugQueryKey,
  hasApiStatus,
  isApiError,
  useApiErrorText,
  workspaceAiSettingsRemove,
  workspaceAiSettingsSave,
  workspaceAiSettingsTest,
} from '@/shared/api';
import { cn } from '@/shared/lib';
import {
  Alert,
  Button,
  Field,
  Input,
  Modal,
  Switch,
  Typography,
  useIsConcealed,
  WaitingNote,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  type AiSettingsDraft,
  type AiSettingsField,
  type AiSettingsValues,
  changedEdits,
  type FieldProblem,
  storedValues,
  toRequest,
} from '../model/ai-settings-form';
import { AiCheckResult, type CheckOutcome } from './ai-check-result';
import { isRefusal } from './ai-refusal';

const FIELDS = [
  'baseUrl',
  'chatModel',
  'apiKey',
  'dailyTokenBudget',
  'rpmLimit',
] as const satisfies readonly AiSettingsField[];

const STATES = ['shared', 'own', 'broken'] as const;

/** A long label wraps on a narrow screen with large text; on one line the height is the kit's own. */
const WRAPPING =
  'h-auto min-h-9 max-w-full py-1 text-center whitespace-normal desktop-s:h-auto desktop-s:min-h-10';

interface Notice {
  palette: 'warning' | 'danger';
  title: string;
}

interface WorkspaceAiSettingsProps {
  workspaceSlug: string;
  settings: WorkspaceAiSettingsResponse;
  /** Where the focus goes once there is nothing left to disconnect. */
  onRemoved: () => void;
}

export function WorkspaceAiSettings({
  workspaceSlug,
  settings: { available, own },
  onRemoved,
}: WorkspaceAiSettingsProps) {
  const t = useTranslations('workspace.aiModel');
  const tCommon = useTranslations('common.actions');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const isHidden = useIsConcealed();
  const id = useId();
  const queryKey = getWorkspaceAiSettingsGetQueryKey(workspaceSlug);

  const [draft, setDraft] = useState<AiSettingsDraft | null>(null);
  // Only whether something is typed: the key itself stays in its input, which React does not own.
  const [hasKey, setHasKey] = useState(false);
  const keyRef = useRef<HTMLInputElement>(null);
  const [problems, setProblems] = useState<Partial<Record<AiSettingsField, string>>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState<'save' | 'remove' | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [outcome, setOutcome] = useState<CheckOutcome | null>(null);
  /** Grows with every check, save and disconnect: the answer of an older check is dropped. */
  const checkRef = useRef(0);
  const [isAsking, setIsAsking] = useState(false);
  const wantsCheckRef = useRef(false);
  const saveRef = useRef<HTMLButtonElement>(null);
  const checkButtonRef = useRef<HTMLButtonElement>(null);
  const disconnectRef = useRef<HTMLButtonElement>(null);
  const wasRemovedRef = useRef(false);

  const stored = storedValues(own);
  const values: AiSettingsValues = { ...stored, ...draft?.edits };
  const isDirty = hasKey || Object.keys(changedEdits(draft?.edits ?? {}, stored)).length > 0;
  const fieldId = (field: AiSettingsField) => `${id}-${field}`;

  // The next step after a save is the check. It takes the focus that the Save button loses.
  useEffect(() => {
    const button = checkButtonRef.current;
    if (!wantsCheckRef.current || !button || button.disabled) return;
    wantsCheckRef.current = false;
    const { activeElement } = document;
    if (activeElement === document.body || activeElement === saveRef.current) button.focus();
  });

  const forget = (field: AiSettingsField) => {
    setProblems((before) => ({ ...before, [field]: undefined }));
    setNotice(null);
  };
  const edit = <Field extends keyof AiSettingsValues>(
    field: Field,
    value: AiSettingsValues[Field],
  ) => {
    if (field !== 'enabled') forget(field);
    setDraft((before) => {
      const edits = changedEdits({ ...before?.edits, [field]: value }, stored);
      if (Object.keys(edits).length === 0 && !hasKey) return null;
      return { base: before ? before.base : (own?.version ?? null), edits };
    });
  };
  const typeKey = (typed: string) => {
    forget('apiKey');
    setHasKey(typed !== '');
    setDraft((before) => {
      if (typed !== '') return before ?? { base: own?.version ?? null, edits: {} };
      return before && Object.keys(before.edits).length > 0 ? before : null;
    });
  };
  const clearKey = () => {
    if (keyRef.current) keyRef.current.value = '';
    setHasKey(false);
  };
  const clearForm = () => {
    clearKey();
    setDraft(null);
    setProblems({});
  };
  const forgetCheck = () => {
    checkRef.current += 1;
    setIsChecking(false);
    setOutcome(null);
  };

  /** Also drops a read that was asked before. */
  const reread = () => queryClient.invalidateQueries({ queryKey, exact: true });
  const refused = () => {
    // Nothing of the settings shows until a read asked from now on succeeds.
    void queryClient.resetQueries({ queryKey, exact: true });
    void queryClient.invalidateQueries({
      queryKey: getWorkspaceGetBySlugQueryKey(workspaceSlug),
    });
  };
  /** Puts the answer of a change into the cache, unless the next account is there by now. */
  const write = async (
    next: WorkspaceAiSettingsResponse,
    session: ReturnType<typeof getSessionStamp>,
  ) => {
    await queryClient.cancelQueries({ queryKey, exact: true });
    if (session !== getSessionStamp()) return false;
    // Only while the section is there: nothing is put back once it has gone.
    queryClient.setQueryData<WorkspaceAiSettingsResponse>(queryKey, (before) => before && next);
    return true;
  };

  const problemText = (field: AiSettingsField, problem: FieldProblem) =>
    problem === 'required' && (field === 'baseUrl' || field === 'chatModel' || field === 'apiKey')
      ? t(`validation.${field}Required`)
      : t(`validation.${field}`);

  const showProblems = (next: Partial<Record<AiSettingsField, string>>) => {
    setProblems(next);
    const first = FIELDS.find((field) => next[field] !== undefined);
    if (first) document.getElementById(fieldId(first))?.focus();
  };

  const save = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (pending || isHidden || !isDirty) return;
    const request = toRequest(
      { ...values, enabled: own !== null && values.enabled },
      keyRef.current?.value ?? '',
      draft?.base === undefined ? (own?.version ?? null) : draft.base,
    );
    if ('problems' in request) {
      showProblems(
        Object.fromEntries(
          Object.entries(request.problems).map(([field, problem]) => [
            field,
            problemText(field as AiSettingsField, problem),
          ]),
        ),
      );
      return;
    }
    const session = getSessionStamp();
    setPending('save');
    setProblems({});
    setNotice(null);
    forgetCheck();
    try {
      // Not a mutation: its variables, the key among them, would stay in the cache.
      const saved = await workspaceAiSettingsSave(workspaceSlug, request.body);
      if (session !== getSessionStamp() || !(await write(saved, session))) return;
      clearForm();
      toast({ palette: 'success', title: t('saved') });
      wantsCheckRef.current = true;
    } catch (error) {
      if (session !== getSessionStamp()) return;
      if (isRefusal(error)) {
        refused();
      } else if (hasApiStatus(error, 409)) {
        clearKey();
        setNotice({ palette: 'warning', title: t('conflict') });
        await reread();
        setDraft((before) => before && { ...before, base: undefined });
      } else if (!isApiError(error)) {
        // No answer: the api may have stored it.
        setNotice({ palette: 'danger', title: t('saveUnknown') });
        await reread();
      } else {
        const issues = getApiIssues(error).filter((issue) =>
          (FIELDS as readonly string[]).includes(issue.path),
        );
        if (issues.length > 0) {
          showProblems(Object.fromEntries(issues.map((issue) => [issue.path, errorText(issue)])));
        } else {
          setNotice({ palette: 'danger', title: errorText(error) });
          if (hasApiStatus(error, 503)) await reread();
        }
      }
    } finally {
      setPending(null);
    }
  };

  const failureText = (error: unknown) => {
    if (hasApiStatus(error, 409)) return t('result.nothingStored');
    if (hasApiStatus(error, 429)) {
      const wait = (error as { body?: { retryAfterMs?: unknown } }).body?.retryAfterMs;
      if (typeof wait === 'number') {
        return wait < 60_000
          ? t('result.retrySeconds', { count: Math.ceil(wait / 1000) })
          : t('result.retryMinutes', { count: Math.ceil(wait / 60_000) });
      }
    }
    // The switches of the server say it all themselves.
    const isSwitch = getApiErrorCode(error)?.code.startsWith('ai.') === true;
    return isSwitch ? errorText(error) : t('result.failed', { reason: errorText(error) });
  };

  const check = async () => {
    if (isChecking || pending || isHidden || !own || isDirty) return;
    const session = getSessionStamp();
    const asked = ++checkRef.current;
    const isLate = () => asked !== checkRef.current || session !== getSessionStamp();
    setIsChecking(true);
    setOutcome(null);
    setNotice(null);
    try {
      const { error } = await workspaceAiSettingsTest(workspaceSlug);
      if (isLate()) return;
      setOutcome({ version: own.version, error });
    } catch (error) {
      if (isLate()) return;
      if (isRefusal(error)) {
        refused();
        return;
      }
      setOutcome({ failure: failureText(error) });
    } finally {
      if (asked === checkRef.current) setIsChecking(false);
    }
    // The last contact is new; the version is not, so an open form stays as it is.
    void reread();
  };

  const remove = async () => {
    if (pending || isHidden) return;
    const session = getSessionStamp();
    setPending('remove');
    setNotice(null);
    forgetCheck();
    try {
      await workspaceAiSettingsRemove(workspaceSlug);
      if (session !== getSessionStamp() || !(await write({ available, own: null }, session)))
        return;
      wasRemovedRef.current = true;
      clearForm();
      toast({ palette: 'success', title: t('disconnected') });
    } catch (error) {
      if (session !== getSessionStamp()) return;
      if (isRefusal(error)) refused();
      else if (!isApiError(error)) {
        setNotice({ palette: 'danger', title: t('removeUnknown') });
        await reread();
      } else setNotice({ palette: 'danger', title: errorText(error) });
    } finally {
      setPending(null);
      setIsAsking(false);
    }
  };

  const isBroken = own?.enabled === true && (!available || !own.apiKeyUsable);
  const state = isBroken ? 'broken' : own?.enabled ? 'own' : 'shared';
  const detail = own
    ? t(own.enabled ? 'detail.on' : 'detail.off', { model: own.chatModel, url: own.baseUrl })
    : t('detail.none');
  const keyHint = !own
    ? t('apiKeyNewHint')
    : !own.apiKeyUsable
      ? t('apiKeyUnusableHint')
      : own.apiKeyLast4
        ? t('apiKeyKeepHint', { last4: own.apiKeyLast4 })
        : t('apiKeyKeepShortHint');
  const isSaving = pending === 'save';
  // Of the settings on the screen: other ones may have been stored since.
  const shownOutcome =
    outcome && 'version' in outcome && outcome.version !== own?.version ? null : outcome;

  const text = (field: Exclude<AiSettingsField, 'apiKey'>, optional: boolean) => (
    <Field
      label={t(field)}
      // The error takes the place of the hint, so that the buttons below hardly move.
      hint={problems[field] ? undefined : t(`${field}Hint`)}
      error={problems[field]}
    >
      <Input
        id={fieldId(field)}
        value={values[field]}
        inputMode={optional ? 'numeric' : undefined}
        autoComplete="off"
        spellCheck={false}
        readOnly={isSaving}
        onChange={(event) => {
          edit(field, event.target.value);
        }}
      />
    </Field>
  );

  const disconnect = (
    <Button
      ref={disconnectRef}
      type="button"
      variant="subtle"
      palette="danger"
      className={WRAPPING}
      disabled={!own || pending !== null}
      onClick={() => {
        wasRemovedRef.current = false;
        setIsAsking(true);
      }}
    >
      {t('disconnect')}
    </Button>
  );

  const noticeAlert = notice ? <Alert palette={notice.palette} title={notice.title} /> : null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        {/* Every variant takes its room, so that a save moves nothing below (UL-836). */}
        <div className="grid">
          {STATES.map((variant) =>
            variant === state ? (
              <Typography
                key={variant}
                as="p"
                weight="700"
                size="body-s"
                data-testid="ai-current"
                className="col-start-1 row-start-1"
              >
                {t(`current.${variant}`)}
              </Typography>
            ) : (
              <span
                key={variant}
                aria-hidden
                data-text={t(`current.${variant}`)}
                className="invisible col-start-1 row-start-1 text-body-s font-bold after:content-[attr(data-text)]"
              />
            ),
          )}
        </div>
        <Typography as="p" size="body-s" color="text-secondary" title={detail} className="truncate">
          {detail}
        </Typography>
        <Typography as="p" size="caption" color="text-secondary">
          {t('sharedHint')}
        </Typography>
      </div>

      {available ? (
        <form className="flex min-w-0 flex-col gap-4" noValidate onSubmit={save}>
          {text('baseUrl', false)}
          {text('chatModel', false)}
          <Field
            label={t('apiKey')}
            hint={problems.apiKey ? undefined : keyHint}
            error={problems.apiKey}
          >
            <Input
              id={fieldId('apiKey')}
              ref={keyRef}
              type="password"
              // Not "off": browsers ignore that here and would fill in the password of this site.
              autoComplete="new-password"
              spellCheck={false}
              readOnly={isSaving}
              onChange={(event) => {
                typeKey(event.target.value);
              }}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            {text('dailyTokenBudget', true)}
            {text('rpmLimit', true)}
          </div>

          <div className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4">
            <Typography as="h3" size="body-s" weight="700">
              {t('notice.title')}
            </Typography>
            <ul className="flex list-disc flex-col gap-1 pl-5 text-body-s text-fg-secondary">
              <li>{t('notice.data')}</li>
              <li>{t('notice.search')}</li>
              <li>{t('notice.openRouter')}</li>
            </ul>
          </div>

          <Switch
            label={t('enabled')}
            checked={own !== null && values.enabled}
            disabled={!own || pending !== null}
            onCheckedChange={(checked) => {
              edit('enabled', checked);
            }}
          />
          <Typography as="p" size="caption" color="text-secondary">
            {t('order')}
          </Typography>

          <div className="flex flex-wrap gap-3">
            <Button
              ref={saveRef}
              type="submit"
              className={WRAPPING}
              loading={isSaving}
              disabled={!isDirty || pending !== null}
            >
              {tCommon('save')}
            </Button>
            <Button
              ref={checkButtonRef}
              type="button"
              variant="secondary"
              disabled={!own || isDirty || pending !== null}
              // Not `disabled` while it runs: the browser would drop the focus.
              aria-busy={isChecking || undefined}
              aria-disabled={isChecking || undefined}
              className={cn(WRAPPING, isChecking && 'cursor-default opacity-45')}
              onClick={() => void check()}
            >
              {t('check')}
            </Button>
            {disconnect}
          </div>
          {/* Below the buttons: what appears here moves none of them. */}
          {noticeAlert}
          <AiCheckResult isChecking={isChecking} outcome={shownOutcome} />
        </form>
      ) : (
        <>
          <Typography as="p" size="body-s">
            {t('unavailable')}
          </Typography>
          {own ? (
            <>
              <Typography as="p" size="body-s" color="text-secondary">
                {own.apiKeyLast4 ? t('savedKey', { last4: own.apiKeyLast4 }) : t('savedKeyShort')}
              </Typography>
              <div className="flex">{disconnect}</div>
            </>
          ) : null}
          {noticeAlert}
        </>
      )}

      {own && available ? (
        <Typography as="p" size="caption" color="text-secondary" className="wrap-break-word">
          {own.lastCheckedAt
            ? t('lastContact', {
                time: format.dateTime(new Date(own.lastCheckedAt), 'dateTime'),
                outcome: own.lastCheckError ? errorText({ code: own.lastCheckError }) : t('worked'),
              })
            : t('noContact')}
        </Typography>
      ) : null}

      <Modal
        isShown={isAsking}
        size="s"
        title={t('disconnectDialog.title')}
        onClose={() => {
          setIsAsking(false);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (wasRemovedRef.current) onRemoved();
          else disconnectRef.current?.focus();
        }}
        secondaryAction={{
          label: tCommon('cancel'),
          onClick: () => {
            setIsAsking(false);
          },
        }}
        primaryAction={{
          label: t('disconnect'),
          palette: 'danger',
          disabled: pending !== null || isHidden,
          onClick: () => void remove(),
        }}
      >
        <p>{t('disconnectDialog.body')}</p>
        <WaitingNote isShown={isHidden}>{t('disconnectDialog.waits')}</WaitingNote>
      </Modal>
    </div>
  );
}
