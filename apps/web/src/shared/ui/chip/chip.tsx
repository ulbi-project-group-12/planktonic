import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/shared/lib';

const chipPalettes = ['brand', 'success', 'warning', 'danger', 'info'] as const;
type ChipPalette = (typeof chipPalettes)[number];

/** neutral — bg.sunken · subtle — *.subtle + palette text · solid — palette fill, white text. */
const chipFills = ['neutral', 'subtle', 'solid'] as const;
type ChipFill = (typeof chipFills)[number];

const neutralClasses = 'bg-sunken text-fg-secondary';

const subtleClasses: Record<ChipPalette, string> = {
  // brand/warning/info texts use the contrast-safe steps: the raw hues fail AA
  // on the blended subtle backgrounds (chip--states axe scan, UL-209).
  brand: 'bg-brand-subtle text-brand-text',
  success: 'bg-success-subtle text-success',
  warning: 'bg-warning-subtle text-warning-hover dark:text-warning',
  danger: 'bg-danger-subtle text-danger',
  info: 'bg-info-subtle text-info-hover dark:text-info',
};

const solidClasses: Record<ChipPalette, string> = {
  brand: 'bg-brand-primary text-on-brand',
  success: 'bg-success-fill text-on-brand',
  warning: 'bg-warning-fill text-on-brand',
  danger: 'bg-danger-fill text-on-brand',
  info: 'bg-info-fill text-on-brand',
};

const dotClasses: Record<ChipPalette, string> = {
  brand: 'bg-brand-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  info: 'bg-info',
};

interface ChipProps {
  /** Palette — for the "subtle" and "solid" fills. */
  palette?: ChipPalette;
  /** Neutral — no accents · subtle — soft background · solid — fill. */
  fill?: ChipFill;
  /** Dot before the text (relevant for the "subtle" fill). */
  dot?: boolean;
  /** Cross icon on the right — a removable multi-select value. */
  onRemove?: () => void;
  children: ReactNode;
  className?: string;
}

/** Chip per the "Atoms — chips" mockup: h 24 · radius full · 12 bold · cross on the right for removal. */
function Chip({
  palette = 'brand',
  fill = 'subtle',
  dot = false,
  onRemove,
  children,
  className,
}: ChipProps) {
  const fillClass =
    fill === 'neutral'
      ? neutralClasses
      : fill === 'subtle'
        ? subtleClasses[palette]
        : solidClasses[palette];

  return (
    <span
      data-slot="chip"
      data-fill={fill}
      className={cn(
        'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-micro font-bold',
        fillClass,
        className,
      )}
    >
      {dot ? (
        <span data-slot="chip-dot" className={cn('size-1.5 rounded-full', dotClasses[palette])} />
      ) : null}
      {children}
      {onRemove ? <RemoveButton onRemove={onRemove} /> : null}
    </span>
  );
}

/** The chip's remove control; only asks for messages when the chip is removable. */
function RemoveButton({ onRemove }: { onRemove: () => void }) {
  const t = useTranslations('ui.chip');
  return (
    <button
      type="button"
      aria-label={t('remove')}
      onClick={onRemove}
      className="-mr-1 pointer-events-auto inline-flex cursor-pointer items-center justify-center rounded-full p-px opacity-60 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-current focus-visible:outline-none"
    >
      <X className="size-3" />
    </button>
  );
}

export { Chip, chipFills, chipPalettes, type ChipFill, type ChipPalette, type ChipProps };
