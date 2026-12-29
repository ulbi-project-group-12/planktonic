'use client';

import { CircleAlert, CircleCheck, CircleX, Info, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/shared/lib';

const alertPalettes = ['success', 'warning', 'danger', 'info'] as const;
type AlertPalette = (typeof alertPalettes)[number];

/** Banners per the mockup: fill {pal}.subtle, border and title in the palette color.
 *  warning/info titles use the -hover step in the light theme: the raw hues fail AA
 *  on the blended subtle backgrounds (3.3 and 4.49).
 *  Focus rings of the close cross take the title color: they sit on the tinted fill,
 *  where the shared --*-ring tokens (tuned for surface/app/sunken) drop to 2.8-2.95:1;
 *  the title steps are AA text on that fill, so the ring keeps 3:1+ (WCAG 1.4.11). */
const paletteClasses: Record<AlertPalette, { box: string; title: string; ring: string }> = {
  success: {
    box: 'border-success bg-success-subtle',
    title: 'text-success',
    ring: 'focus-visible:ring-success',
  },
  warning: {
    box: 'border-warning bg-warning-subtle',
    title: 'text-warning-hover dark:text-warning',
    ring: 'focus-visible:ring-warning-hover dark:focus-visible:ring-warning',
  },
  danger: {
    box: 'border-danger bg-danger-subtle',
    title: 'text-danger',
    ring: 'focus-visible:ring-danger',
  },
  info: {
    box: 'border-info bg-info-subtle',
    title: 'text-info-hover dark:text-info',
    ring: 'focus-visible:ring-info-hover dark:focus-visible:ring-info',
  },
};

const paletteIcons: Record<AlertPalette, typeof CircleCheck> = {
  success: CircleCheck,
  warning: CircleAlert,
  danger: CircleX,
  info: Info,
};

interface AlertAction {
  /** Action link label. */
  label: string;
  onClick?: () => void;
  /** The action is under way: clicks do nothing, and the button keeps the focus. */
  busy?: boolean;
}

interface AlertProps {
  /** Banner semantics: success / warning / danger / info. */
  palette?: AlertPalette;
  /** One-line title. */
  title: string;
  /** Text under the title. */
  description?: string;
  /** Action link under the text. */
  action?: AlertAction;
  /** Cross icon on the right; closing is via onClose. */
  closable?: boolean;
  onClose?: () => void;
  className?: string;
  /**
   * Live-region semantics: assertive alert by default, polite status for ongoing state, `null`
   * for none (the caller owns a live region that stays mounted around the alert).
   */
  role?: 'alert' | 'status' | null;
}

/** Alert per the "Atoms — alerts" mockup: icon + title (+ text, action, cross). */
function Alert({
  palette = 'success',
  role = 'alert',
  title,
  description,
  action,
  closable = false,
  onClose,
  className,
}: AlertProps) {
  const t = useTranslations('ui.alert');
  const Icon = paletteIcons[palette];
  const { box, title: titleColor, ring } = paletteClasses[palette];

  return (
    <div
      data-slot="alert"
      data-palette={palette}
      role={role ?? undefined}
      className={cn('flex items-start gap-3 rounded-xl border p-4', box, className)}
    >
      <Icon className={cn('mt-0.5 size-5 shrink-0', titleColor)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div data-slot="alert-title" className={cn('text-body-s leading-5 font-bold', titleColor)}>
          {title}
        </div>
        {description ? (
          <div data-slot="alert-description" className="text-body-s leading-5 text-fg-secondary">
            {description}
          </div>
        ) : null}
        {action ? (
          <button
            type="button"
            data-slot="alert-action"
            onClick={action.busy ? undefined : action.onClick}
            // Not `disabled`: the browser would drop the focus to the body.
            aria-disabled={action.busy ? true : undefined}
            aria-busy={action.busy ? true : undefined}
            className={cn(
              'w-fit cursor-pointer rounded-sm text-left text-body-s leading-5 font-bold outline-none hover:underline',
              'focus-visible:ring-3 focus-visible:ring-current',
              'aria-disabled:cursor-default aria-disabled:opacity-45 aria-disabled:hover:no-underline',
              titleColor,
            )}
          >
            {action.label}
          </button>
        ) : null}
      </div>
      {closable ? (
        <button
          type="button"
          data-slot="alert-close"
          aria-label={t('close')}
          onClick={onClose}
          className={cn(
            'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-fg-muted transition-colors outline-none hover:bg-surface hover:text-fg-primary focus-visible:ring-3',
            ring,
          )}
        >
          <X className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

export { Alert, alertPalettes, type AlertAction, type AlertPalette, type AlertProps };
