'use client';

import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useProjects } from '@/entities/project';
import { useWorkspaceMembers } from '@/entities/workspace';
import { useChannelList } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Input, Select } from '@/shared/ui';
import { hasSearchFilters, type SearchFilters } from '../model/search-filters';

interface SearchFiltersPanelProps {
  workspaceSlug: string;
  q: string;
  filters: SearchFilters;
}

/**
 * The filters of a message search (UL-364): project, channel of that project, author and a range
 * of days. Every change is a new URL pushed to the history, so the address can be shared and
 * "back" returns to the previous filters. The server narrows only within what the user may
 * read, so the lists here are a convenience, not a guard.
 */
export function SearchFiltersPanel({ workspaceSlug, q, filters }: SearchFiltersPanelProps) {
  const t = useTranslations('search.filters');
  const router = useRouter();
  const projects = useProjects(workspaceSlug);
  const members = useWorkspaceMembers(workspaceSlug);
  const channels = useChannelList(workspaceSlug, filters.project ?? '', {
    query: { enabled: filters.project !== undefined },
  });

  function apply(next: SearchFilters) {
    router.push(routes.workspaceSearch(workspaceSlug, q, { ...next }));
  }

  return (
    <form
      aria-label={t('label')}
      className="grid grid-cols-1 gap-3 desktop-s:grid-cols-3"
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      <Select
        aria-label={t('project')}
        placeholder={t('anyProject')}
        options={(projects.data ?? []).map((project) => ({
          value: project.key,
          label: project.name,
        }))}
        value={filters.project === undefined ? [] : [filters.project]}
        onValueChange={([project]) => {
          // Another project's channel would match nothing: the channel goes with the project.
          apply({ ...filters, project, channel: undefined });
        }}
      />
      <Select
        aria-label={t('channel')}
        placeholder={filters.project === undefined ? t('chooseProjectFirst') : t('anyChannel')}
        disabled={filters.project === undefined}
        options={(channels.data ?? []).map((channel) => ({
          value: channel.id,
          label: `#${channel.name}`,
        }))}
        value={filters.channel === undefined ? [] : [filters.channel]}
        onValueChange={([channel]) => {
          apply({ ...filters, channel });
        }}
      />
      <Select
        aria-label={t('author')}
        placeholder={t('anyAuthor')}
        searchable
        options={(members.data ?? []).map((member) => ({
          value: member.userId,
          label: member.name,
        }))}
        value={filters.author === undefined ? [] : [filters.author]}
        onValueChange={([author]) => {
          apply({ ...filters, author });
        }}
      />
      <Input
        type="date"
        aria-label={t('from')}
        value={filters.from ?? ''}
        max={filters.to}
        onChange={(event) => {
          apply({ ...filters, from: event.target.value || undefined });
        }}
      />
      <Input
        type="date"
        aria-label={t('to')}
        value={filters.to ?? ''}
        min={filters.from}
        onChange={(event) => {
          apply({ ...filters, to: event.target.value || undefined });
        }}
      />
      {hasSearchFilters(filters) ? (
        <Button
          type="button"
          variant="secondary"
          size="m"
          onClick={() => {
            apply({});
          }}
        >
          {t('reset')}
        </Button>
      ) : null}
    </form>
  );
}
