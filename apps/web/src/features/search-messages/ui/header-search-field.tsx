'use client';

import { type SyntheticEvent, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { SEARCH_QUERY_MAX_LENGTH } from '@app/contracts';
import { routes } from '@/shared/config';
import { Input } from '@/shared/ui';
import { normalizeSearchQuery } from '../model/use-message-search';

interface HeaderSearchFieldProps {
  workspaceSlug: string;
  className?: string;
}

/**
 * The search field of the header. A query is sent on Enter, not on every letter: each search
 * is a ranked full-text query on the server, and the results page keeps it in the URL (`?q=`),
 * so "back" returns to the previous search and the link can be shared.
 */
export function HeaderSearchField({ workspaceSlug, className }: HeaderSearchFieldProps) {
  const t = useTranslations('search.field');
  const router = useRouter();
  const current = useSearchParams().get('q') ?? '';
  const [value, setValue] = useState(current);
  const [shown, setShown] = useState(current);

  // On the results page the field shows the query of the URL, also after "back": adjusted
  // during render when the URL changes, not in an effect (no extra render with a stale value).
  if (shown !== current) {
    setShown(current);
    setValue(current);
  }

  function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const q = normalizeSearchQuery(value);
    if (q === '') return;
    router.push(routes.workspaceSearch(workspaceSlug, q));
  }

  return (
    <form role="search" onSubmit={submit} className={className}>
      <Input
        type="search"
        value={value}
        maxLength={SEARCH_QUERY_MAX_LENGTH}
        onChange={(event) => {
          setValue(event.target.value);
        }}
        placeholder={t('placeholder')}
        aria-label={t('label')}
        icon={<Search className="size-4" />}
      />
    </form>
  );
}
