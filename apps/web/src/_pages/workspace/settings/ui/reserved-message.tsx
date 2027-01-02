import { cn } from '@/shared/lib';

/**
 * The hint or the error of a field, in the room of the longest text it can have: nothing below moves
 * when one takes the place of another (UL-836).
 */
export function ReservedMessage({
  hint,
  error,
  others,
}: {
  hint: string;
  error: string | undefined;
  /** Every text the place can show. They are drawn unseen and are not read out. */
  others: readonly string[];
}) {
  return (
    <span className="grid">
      <span className={cn('col-start-1 row-start-1', error !== undefined && 'text-danger')}>
        {error ?? hint}
      </span>
      {[...new Set(others)].map((text) => (
        <span
          key={text}
          aria-hidden
          data-text={text}
          className="invisible col-start-1 row-start-1 after:content-[attr(data-text)]"
        />
      ))}
    </span>
  );
}
