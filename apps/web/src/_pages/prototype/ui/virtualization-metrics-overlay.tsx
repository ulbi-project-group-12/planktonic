'use client';

import { useEffect, useReducer } from 'react';
import { useTranslations } from 'next-intl';
import type { SpikeMetrics } from '../model/virtualization-metrics';

// EXPERIMENTAL (UL-188 spike): the numbers panel. Metrics live outside React (mutation during
// scroll would re-render constantly), so this just re-reads them on a slow interval.

function ms(value: number | undefined): string {
  return value === undefined ? '—' : `${value.toFixed(0)} ms`;
}

function row(label: string, value: string): string {
  return `${label}: ${value}`;
}

export function VirtualizationMetricsOverlay({
  metrics,
  scrollTestRunning,
}: Readonly<{ metrics: SpikeMetrics; scrollTestRunning: boolean }>) {
  const t = useTranslations('chat.prototype.virtualization');
  const [, rerender] = useReducer((tick: number) => tick + 1, 0);

  useEffect(() => {
    const timer = setInterval(rerender, 300);
    return () => {
      clearInterval(timer);
    };
  }, []);

  const drifts = metrics.prependDriftsPx;
  const maxDrift = drifts.length === 0 ? undefined : Math.max(...drifts);
  const visible =
    metrics.visibleFirstSeq === undefined || metrics.visibleLastSeq === undefined
      ? '—'
      : `${metrics.visibleFirstSeq} – ${metrics.visibleLastSeq}`;

  return (
    <aside
      aria-label={t('metricsLabel')}
      className="bg-sunken text-caption pointer-events-none absolute right-3 top-3 z-10 w-72 rounded-button border border-line p-3 font-mono leading-relaxed opacity-90"
    >
      <div className="font-bold">{t('metricsTitle')}</div>
      <div>{row('open (mount→paint)', ms(metrics.openMs))}</div>
      <div>{row('visible seq', visible)}</div>
      <div>{row('DOM rows', String(metrics.domRows))}</div>
      <div>{row('pages loaded', String(metrics.pagesLoaded))}</div>
      <div>
        {row(
          'prepend drift px',
          drifts.length === 0
            ? '—'
            : `${drifts.map((px) => px.toFixed(0)).join(', ')} (max ${(maxDrift ?? 0).toFixed(0)})`,
        )}
      </div>
      <div>
        {row(
          'long tasks',
          `${String(metrics.longTaskCount)} / ${metrics.longTaskTotalMs.toFixed(0)} ms`,
        )}
      </div>
      <div>
        {row(
          'frames (scroll test)',
          scrollTestRunning
            ? 'recording…'
            : `${String(metrics.framesTotal)} total, ${String(metrics.framesOver32ms)} over 32ms, max ${metrics.frameMaxMs.toFixed(0)}ms`,
        )}
      </div>
    </aside>
  );
}
