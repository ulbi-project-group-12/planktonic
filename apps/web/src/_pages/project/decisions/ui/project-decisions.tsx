'use client';

import { useFormatter, useTranslations } from 'next-intl';
import Link from 'next/link';
import { type RefObject, useEffect, useRef, useState } from 'react';
import type { DecisionResponse } from '@app/contracts';
import { useDecisions } from '@/entities/decision';
import { hasApiStatus, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Skeleton, Typography } from '@/shared/ui';
import { useLiveDecisionSources } from '../model/live-sources';
import { buildDecisionChains, type DecisionChain, type ReplacedDecision } from '../model/chains';
import { SupersedeDecisionDialog } from './supersede-decision-dialog';

interface ProjectDecisionsProps {
  workspaceSlug: string;
  projectKey: string;
}

const columnClass = 'mx-auto flex w-full max-w-3xl flex-col gap-6 p-8';

/**
 * As tall as the tallest state (two lines on a narrow screen): the list is read again while it is
 * open, and the "Replace" button below must not move when a source is deleted or closed (UL-836).
 */
const sourceClass =
  'flex min-h-5 flex-wrap content-start items-baseline gap-x-3 max-desktop-s:min-h-10';

/** The discussion a decision was saved from, as far as this reader may follow it. */
function DecisionSource({
  workspaceSlug,
  decision: { sourceMessage, sourceThread },
}: {
  workspaceSlug: string;
  decision: DecisionResponse;
}) {
  const t = useTranslations('project.decisions');
  const source = sourceThread ?? sourceMessage;
  if (!source) return null;
  const id = sourceThread ? sourceThread.rootId : sourceMessage?.messageId;
  // The link is only worth following when the reader may read the channel: a project member
  // outside a private channel sees the decision, not the discussion.
  if (!source.channelReadable || source.channelId === null || id == null) {
    return (
      <div className={sourceClass}>
        <Typography size="caption" color="text-secondary">
          {t('source.noAccess')}
        </Typography>
      </div>
    );
  }
  return (
    <div className={sourceClass}>
      {source.deleted ? (
        <Typography size="caption" color="text-secondary">
          {t('source.deleted')}
        </Typography>
      ) : null}
      {/* The replies of a thread outlive its first message; of a deleted message nothing is left. */}
      {sourceThread || !source.deleted ? (
        <Link
          href={routes.channel(
            workspaceSlug,
            source.channelId,
            sourceThread ? { thread: id } : { message: id },
          )}
          className="w-fit text-body-s text-brand-text hover:underline"
        >
          {sourceThread ? t('source.openThread') : t('source.open')}
        </Link>
      ) : null}
    </div>
  );
}

function DecisionMeta({ decision }: { decision: DecisionResponse }) {
  const t = useTranslations('project.decisions');
  const format = useFormatter();
  return (
    <Typography size="caption" color="text-secondary">
      {t('list.meta', {
        author: decision.author.name,
        date: format.dateTime(new Date(decision.createdAt), 'dateTime'),
      })}
    </Typography>
  );
}

function DecisionText({
  workspaceSlug,
  decision,
}: {
  workspaceSlug: string;
  decision: DecisionResponse;
}) {
  return (
    <>
      <Typography as="p" className="wrap-anywhere whitespace-pre-wrap">
        {decision.body}
      </Typography>
      <DecisionSource workspaceSlug={workspaceSlug} decision={decision} />
    </>
  );
}

const anchorId = (id: string) => `decision-${id}`;
const anchorClass = 'w-fit text-body-s wrap-anywhere text-brand-text hover:underline';

/** «Replaced» in words, right under the title, so it does not depend on colour. */
function ReplacedLabel() {
  const t = useTranslations('project.decisions');
  return (
    <span className="w-fit rounded-full bg-sunken px-2 text-caption text-fg-secondary">
      {t('chain.replaced')}
    </span>
  );
}

/** A decision that is no longer in force: why, what came instead, and its text on demand. */
function ReplacedItem({
  workspaceSlug,
  link: { decision, replacedBy },
}: {
  workspaceSlug: string;
  link: ReplacedDecision;
}) {
  const t = useTranslations('project.decisions');
  return (
    <li id={anchorId(decision.id)} className="flex flex-col gap-1 border-l-2 border-line pl-4">
      <Typography as="h4" size="body-s" weight="700" className="wrap-anywhere">
        {decision.title}
      </Typography>
      <ReplacedLabel />
      <DecisionMeta decision={decision} />
      <Typography as="p" className="wrap-anywhere whitespace-pre-wrap">
        {t('chain.reason', { reason: replacedBy.supersedeReason ?? '' })}
      </Typography>
      <a href={`#${anchorId(replacedBy.id)}`} className={anchorClass}>
        {t('chain.replacedBy', { title: replacedBy.title })}
      </a>
      <details>
        <summary className="w-fit cursor-pointer text-body-s text-fg-secondary">
          {t('chain.showBody')}
        </summary>
        <div className="flex flex-col gap-2 pt-2">
          <DecisionText workspaceSlug={workspaceSlug} decision={decision} />
        </div>
      </details>
    </li>
  );
}

function DecisionCard({
  workspaceSlug,
  chain: { current, predecessors },
  onReplace,
}: {
  workspaceSlug: string;
  chain: DecisionChain;
  onReplace: (decision: DecisionResponse, opener: HTMLElement) => void;
}) {
  const t = useTranslations('project.decisions');
  return (
    <li id={anchorId(current.id)} className="flex flex-col gap-2 rounded-lg border border-line p-4">
      <Typography as="h2" size="h5" className="wrap-anywhere">
        {current.title}
      </Typography>
      {current.status === 'SUPERSEDED' ? <ReplacedLabel /> : null}
      <DecisionMeta decision={current} />
      {current.supersedes && predecessors.length > 0 ? (
        <a href={`#${anchorId(current.supersedes.id)}`} className={anchorClass}>
          {t('chain.replaces', { title: current.supersedes.title })}
        </a>
      ) : null}
      {/* The old decision is not on the page: a link would lead nowhere. */}
      {current.supersedes && predecessors.length === 0 ? (
        <Typography size="body-s" color="text-secondary" className="wrap-anywhere">
          {t('chain.replaces', { title: current.supersedes.title })}
        </Typography>
      ) : null}
      <DecisionText workspaceSlug={workspaceSlug} decision={current} />
      {current.status === 'ACCEPTED' ? (
        <Button
          type="button"
          variant="secondary"
          size="s"
          className="w-fit"
          aria-label={t('replace.actionFor', { title: current.title })}
          onClick={(event) => {
            onReplace(current, event.currentTarget);
          }}
        >
          {t('replace.action')}
        </Button>
      ) : null}
      {predecessors.length > 0 ? (
        <section className="flex flex-col gap-3 pt-2">
          <Typography as="h3" size="caption" weight="700" color="text-secondary">
            {t('chain.title')}
          </Typography>
          <ol className="flex flex-col gap-4">
            {predecessors.map((link) => (
              <ReplacedItem key={link.decision.id} workspaceSlug={workspaceSlug} link={link} />
            ))}
          </ol>
        </section>
      ) : null}
    </li>
  );
}

/**
 * The project's decisions tab (UL-377). The window that replaces a decision (UL-379) lives here
 * and not in a card or the list: both change or give way to an error when the list is read again,
 * and the typed text must not go with them.
 */
export function ProjectDecisions({ workspaceSlug, projectKey }: ProjectDecisionsProps) {
  const [replacing, setReplacing] = useState<DecisionResponse | null>(null);
  // The kit's Modal has no Dialog.Trigger, so the focus is given back here once it is closed: to
  // the button, or to the page title if the button is gone: the list has changed or was refused.
  const openerRef = useRef<HTMLElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (replacing !== null || openerRef.current === null) return;
    (openerRef.current.isConnected ? openerRef.current : titleRef.current)?.focus();
    openerRef.current = null;
  }, [replacing]);

  return (
    <>
      <DecisionList
        workspaceSlug={workspaceSlug}
        projectKey={projectKey}
        titleRef={titleRef}
        onReplace={(decision, opener) => {
          openerRef.current = opener;
          setReplacing(decision);
        }}
      />
      {replacing ? (
        <SupersedeDecisionDialog
          workspaceSlug={workspaceSlug}
          projectKey={projectKey}
          decision={replacing}
          onClose={() => {
            setReplacing(null);
          }}
        />
      ) : null}
    </>
  );
}

/** The decision log: current decisions, newest first, each with the ones it replaced. */
function DecisionList({
  workspaceSlug,
  projectKey,
  titleRef,
  onReplace,
}: ProjectDecisionsProps & {
  titleRef: RefObject<HTMLHeadingElement | null>;
  onReplace: (decision: DecisionResponse, opener: HTMLElement) => void;
}) {
  const t = useTranslations('project.decisions');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const decisions = useDecisions(workspaceSlug, projectKey);
  useLiveDecisionSources(workspaceSlug, projectKey);

  if (decisions.isPending) {
    return (
      <main className={columnClass} role="status" aria-label={t('list.loading')}>
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-32 w-full" />
      </main>
    );
  }

  const notFound = decisions.isError && hasApiStatus(decisions.error, 404);
  const forbidden = decisions.isError && hasApiStatus(decisions.error, 403);
  if (decisions.isError && (decisions.data === undefined || notFound || forbidden)) {
    return (
      <main className={columnClass}>
        <Typography as="h1" size="h3" ref={titleRef} tabIndex={-1} className="outline-none">
          {notFound ? t('list.notFound') : forbidden ? t('list.forbidden') : t('list.loadFailed')}
        </Typography>
        <Typography color="text-secondary">
          {notFound
            ? t('list.notFoundHint')
            : forbidden
              ? errorText({ code: 'decision.read_forbidden' })
              : errorText({ code: 'server.internal' })}
        </Typography>
        {notFound || forbidden ? (
          <Link
            href={routes.project(workspaceSlug, projectKey)}
            className="w-fit text-brand-text hover:underline"
          >
            {t('list.backToProject')}
          </Link>
        ) : (
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            loading={decisions.isFetching}
            onClick={() => {
              void decisions.refetch();
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        )}
      </main>
    );
  }

  return (
    <main className={columnClass}>
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3" ref={titleRef} tabIndex={-1} className="outline-none">
          {t('list.title')}
        </Typography>
        <Typography size="caption" color="text-secondary">
          {t('list.subtitle', { project: projectKey })}
        </Typography>
      </div>
      {decisions.isError ? (
        <Alert
          palette="warning"
          title={t('list.refreshFailed')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void decisions.refetch();
            },
          }}
        />
      ) : null}
      {decisions.data.length === 0 ? (
        <Typography color="text-secondary">{t('list.empty')}</Typography>
      ) : (
        <ul className="flex flex-col gap-4" aria-label={t('list.title')}>
          {/* Keyed by the first decision of the chain: a card stays the same element, with its
              focus, when its decision is replaced. */}
          {buildDecisionChains(decisions.data).map((chain) => (
            <DecisionCard
              key={chain.rootId}
              workspaceSlug={workspaceSlug}
              chain={chain}
              onReplace={onReplace}
            />
          ))}
        </ul>
      )}
    </main>
  );
}
