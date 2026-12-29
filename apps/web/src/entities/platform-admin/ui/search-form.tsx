'use client';

import { ADMIN_USERS_QUERY_MAX_LENGTH } from '@app/contracts';
import { Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useId } from 'react';
import { cn } from '@/shared/lib';
import { Input } from '@/shared/ui';
import { searchOf } from '../model/search';

interface SearchFormProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Enter: send at once. Not called for a text that is too short. */
  onSubmit: (q: string | undefined) => void;
}

/** The search field of an admin list, with the line under it kept for the "too short" hint. */
export function SearchForm({ label, value, onChange, onSubmit }: Readonly<SearchFormProps>) {
  const t = useTranslations('admin.common');
  const hintId = useId();
  const tooShort = searchOf(value) === null;
  return (
    <form
      role="search"
      className="flex min-w-0 flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        const next = searchOf(value);
        if (next !== null) onSubmit(next.q);
      }}
    >
      <Input
        type="search"
        label={label}
        value={value}
        maxLength={ADMIN_USERS_QUERY_MAX_LENGTH}
        autoComplete="off"
        icon={<Search />}
        aria-describedby={tooShort ? hintId : undefined}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
      <p id={hintId} className={cn('text-caption text-fg-muted', !tooShort && 'invisible')}>
        {t('searchHint')}
      </p>
    </form>
  );
}
