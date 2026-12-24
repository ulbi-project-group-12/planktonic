'use client';

import { useTranslations } from 'next-intl';
import { useApiErrorText } from '@/shared/api';
import { Button, Skeleton, Spinner } from '@/shared/ui';
import { Typography } from '@/shared/ui/typography';
import { useProjects } from '@/entities/project';
import { type SearchFilters, toApiFilters } from '../model/search-filters';
import { useMessageSearch } from '../model/use-message-search';
import { SearchResultRow } from './search-result-row';

interface SearchResultsProps {
  workspaceSlug: string;
  /** The normalized query; empty means the user has not searched yet. */
  q: string;
  /** The filters of the URL (UL-364). */
  filters?: SearchFilters;
}

/** The result list of a message search with its loading, empty, error and paging states. */
export function SearchResults({ workspaceSlug, q, filters = {} }: SearchResultsProps) {
  const t = useTranslations('search.results');
  // The URL names the project by its key; the API takes its id. A key the user cannot see
  // matches nothing, the same as a project without hits.
  const projects = useProjects(workspaceSlug);
  const projectId =
    filters.project === undefined
      ? undefined
      : projects.data?.find((project) => project.key === filters.project)?.id;
  const projectResolved = filters.project === undefined || projects.data !== undefined;
  const unknownProject =
    filters.project !== undefined && projectResolved && projectId === undefined;
  const { search, isUnconfirmed } = useMessageSearch(
    workspaceSlug,
    q,
    toApiFilters(filters, projectId),
    projectResolved && !unknownProject,
  );
  const errorText = useApiErrorText();

  if (q === '') {
    return (
      <Typography as="p" size="body-s" color="text-secondary">
        {t('prompt')}
      </Typography>
    );
  }

  if (unknownProject) {
    return (
      <Typography as="p" size="body-s" color="text-secondary">
        {t('empty', { q })}
      </Typography>
    );
  }

  if (search.isPending) {
    return (
      <div role="status" aria-label={t('loading')} className="flex flex-col gap-3">
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} className="h-14 w-full" />
        ))}
      </div>
    );
  }

  const failure = search.isError ? (
    <div role="alert" className="flex flex-col items-start gap-3">
      <Typography as="p" size="body-s">
        {t('error')}
      </Typography>
      <Typography as="p" size="body-s" color="text-secondary">
        {errorText(search.error)}
      </Typography>
      <Button variant="secondary" size="s" onClick={() => void search.refetch()}>
        {t('retry')}
      </Button>
    </div>
  ) : null;

  // A failed first page leaves no data; a failed later page or refresh keeps the hits already shown.
  const hits = search.data?.pages.flatMap((page) => page.items) ?? [];
  if (hits.length === 0 && failure) return failure;
  if (hits.length === 0) {
    // Hits of a lost channel are taken out by hand: only the server can say that none is left.
    return (
      <Typography
        as="p"
        size="body-s"
        color="text-secondary"
        className={isUnconfirmed ? 'invisible' : undefined}
      >
        {t('empty', { q })}
      </Typography>
    );
  }

  const approximate = search.data?.pages[0]?.approximate === true;

  return (
    <section aria-label={t('label', { q })} className="flex flex-col gap-3">
      {approximate ? (
        <Typography as="p" size="body-s" color="text-secondary">
          {t('approximate', { q })}
        </Typography>
      ) : null}
      <ul className="flex flex-col">
        {hits.map((hit) => (
          <SearchResultRow key={hit.id} workspaceSlug={workspaceSlug} hit={hit} />
        ))}
      </ul>
      {search.hasNextPage ? (
        <Button
          variant="secondary"
          size="s"
          className="self-center"
          disabled={search.isFetchingNextPage}
          onClick={() => void search.fetchNextPage()}
        >
          {search.isFetchingNextPage ? <Spinner size="s" /> : null}
          {t('more')}
        </Button>
      ) : null}
      {search.isFetchNextPageError ? (
        <Typography as="p" size="body-s" color="danger-hover" role="alert">
          {t('moreError')}
        </Typography>
      ) : null}
      {/* Under the hits, so that it does not move them. */}
      {search.isRefetchError ? failure : null}
    </section>
  );
}
