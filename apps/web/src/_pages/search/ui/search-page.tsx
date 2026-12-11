'use client';

import { Suspense } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  normalizeSearchQuery,
  readSearchFilters,
  SearchFiltersPanel,
  SearchResults,
} from '@/features/search-messages';
import { Typography } from '@/shared/ui/typography';

function SearchPageContent() {
  const t = useTranslations('search.page');
  const params = useParams<{ workspaceSlug: string }>();
  const searchParams = useSearchParams();
  const q = normalizeSearchQuery(searchParams.get('q'));
  const filters = readSearchFilters(searchParams);

  return (
    <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
      <Typography as="h1" size="h3">
        {q === '' ? t('title') : t('titleWithQuery', { q })}
      </Typography>
      {q === '' ? null : (
        <SearchFiltersPanel workspaceSlug={params.workspaceSlug} q={q} filters={filters} />
      )}
      <SearchResults workspaceSlug={params.workspaceSlug} q={q} filters={filters} />
    </main>
  );
}

/**
 * Message search results of the workspace (UL-381). The query is read from the URL (`?q=`), so
 * the page can be shared and "back" restores the previous search; the filters of UL-364 live
 * there too. `useSearchParams` needs a Suspense boundary, or the Next.js build fails.
 */
export function SearchPage() {
  return (
    <Suspense>
      <SearchPageContent />
    </Suspense>
  );
}
