import { useTranslations } from 'next-intl';
import { SmilePlus } from 'lucide-react';
import type { MessageReaction } from '@app/contracts';
import { cn } from '@/shared/lib';

interface MessageReactionsProps {
  reactions: readonly MessageReaction[];
  /** A click on a chip: put the emoji (`on`) or take it back. Without it the chips are read-only. */
  onToggle?: (emoji: string, on: boolean) => void;
  /** The trailing "add" button that opens the emoji choice; hidden without it. */
  onAdd?: () => void;
}

/**
 * Reaction chips under a message (UL-246): the emoji, how many put it, and the reader's own
 * chips marked (pressed). The server sends the chips in display order; the component renders
 * what it is given.
 */
export function MessageReactions({ reactions, onToggle, onAdd }: MessageReactionsProps) {
  const t = useTranslations('chat.reactions');
  if (reactions.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1" role="group" aria-label={t('label')}>
      {reactions.map((chip) => (
        <button
          key={chip.emoji}
          type="button"
          disabled={onToggle === undefined}
          aria-pressed={chip.mine}
          aria-label={t(chip.mine ? 'chipMine' : 'chip', { emoji: chip.emoji, count: chip.count })}
          onClick={() => onToggle?.(chip.emoji, !chip.mine)}
          className={cn(
            'inline-flex h-6 items-center gap-1 rounded-full border px-2 text-caption transition-colors focus-visible:ring-2 focus-visible:ring-brand-ring disabled:cursor-default',
            chip.mine
              ? 'border-brand-primary bg-brand-subtle font-bold text-brand-text'
              : 'border-line bg-surface text-fg-secondary enabled:hover:bg-sunken',
          )}
        >
          <span aria-hidden>{chip.emoji}</span>
          <span aria-hidden>{chip.count}</span>
        </button>
      ))}
      {onAdd ? (
        <button
          type="button"
          aria-label={t('add')}
          onClick={onAdd}
          className="inline-flex h-6 items-center rounded-full border border-line bg-surface px-2 text-fg-muted transition-colors hover:bg-sunken focus-visible:ring-2 focus-visible:ring-brand-ring"
        >
          <SmilePlus className="size-3.5" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}
