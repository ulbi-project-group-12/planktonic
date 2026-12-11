'use client';

import { useTranslations } from 'next-intl';
import { Users } from 'lucide-react';
import { cn } from '@/shared/lib';
import { Avatar } from '@/shared/ui';
import { HERE_PICK_ID, type MentionCandidate } from '../model/mention-input';

interface MentionSuggestionsProps {
  id: string;
  options: readonly MentionCandidate[];
  activeIndex: number;
  onPick: (option: MentionCandidate) => void;
}

/** The option's element id, for the textarea's `aria-activedescendant`. */
export function mentionOptionId(listId: string, index: number): string {
  return `${listId}-${String(index)}`;
}

/**
 * The `@` suggestion list above the composer (UL-253): a `listbox` the textarea controls as a
 * combobox. Focus stays in the textarea; the active option follows the arrow keys and is announced
 * through `aria-activedescendant`.
 */
export function MentionSuggestions({ id, options, activeIndex, onPick }: MentionSuggestionsProps) {
  const t = useTranslations('chat.composer.mentions');

  return (
    <ul
      id={id}
      role="listbox"
      aria-label={t('list')}
      className="absolute right-0 bottom-full left-0 z-10 mb-1 max-h-64 overflow-y-auto rounded-lg border border-line bg-surface p-1 shadow-md"
    >
      {options.map((option, index) => {
        const active = index === activeIndex;
        const isHere = option.userId === HERE_PICK_ID;
        return (
          <li
            key={option.userId}
            id={mentionOptionId(id, index)}
            role="option"
            aria-selected={active}
            className={cn(
              'flex cursor-pointer items-center gap-2 rounded-button px-2 py-1.5 text-body-s text-fg-primary',
              active && 'bg-sunken',
            )}
            // Keeps focus (and the caret) in the textarea.
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              onPick(option);
            }}
          >
            {isHere ? (
              <span className="flex size-6 items-center justify-center rounded-full bg-sunken">
                <Users className="size-3.5" aria-hidden />
              </span>
            ) : (
              <span aria-hidden>
                <Avatar name={option.name} size="s" />
              </span>
            )}
            <span data-slot="mention-name" className="min-w-0 truncate font-semibold">
              {isHere ? '@here' : (option.label ?? option.name)}
            </span>
            {isHere ? <span className="truncate text-fg-muted">{t('here')}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}
