import { useEffect, useState } from 'react';

interface SpacingToken {
  /** Token name — the utility suffix: p-sp-s, gap-sp-m, m-sp-1xl, … */
  name: string;
  /** Raw CSS variable from tokens/spacings.css. */
  cssVar: string;
  /** Literal width utility for the demo bar (Tailwind picks it up from the source). */
  barClass: string;
  /** Same value on mobile and desktop. */
  fixed: boolean;
}

const spacingTokens: SpacingToken[] = [
  { name: 'zero', cssVar: '--space-zero', barClass: 'w-sp-zero', fixed: true },
  { name: 'nano', cssVar: '--space-nano', barClass: 'w-sp-nano', fixed: false },
  { name: 'nano-fix', cssVar: '--space-nano-fix', barClass: 'w-sp-nano-fix', fixed: true },
  { name: 'micro', cssVar: '--space-micro', barClass: 'w-sp-micro', fixed: true },
  { name: 's', cssVar: '--space-s', barClass: 'w-sp-s', fixed: false },
  { name: 'm', cssVar: '--space-m', barClass: 'w-sp-m', fixed: false },
  { name: 'l', cssVar: '--space-l', barClass: 'w-sp-l', fixed: false },
  { name: 'xl', cssVar: '--space-xl', barClass: 'w-sp-xl', fixed: false },
  { name: 's-fix', cssVar: '--space-s-fix', barClass: 'w-sp-s-fix', fixed: true },
  { name: 'm-fix', cssVar: '--space-m-fix', barClass: 'w-sp-m-fix', fixed: true },
  { name: 'l-fix', cssVar: '--space-l-fix', barClass: 'w-sp-l-fix', fixed: true },
  { name: '1xl', cssVar: '--space-1xl', barClass: 'w-sp-1xl', fixed: false },
  { name: '2xl', cssVar: '--space-2xl', barClass: 'w-sp-2xl', fixed: false },
  { name: '3xl', cssVar: '--space-3xl', barClass: 'w-sp-3xl', fixed: false },
  { name: '4xl', cssVar: '--space-4xl', barClass: 'w-sp-4xl', fixed: false },
  { name: '5xl', cssVar: '--space-5xl', barClass: 'w-sp-5xl', fixed: false },
  { name: '6xl', cssVar: '--space-6xl', barClass: 'w-sp-6xl', fixed: false },
  { name: '7xl', cssVar: '--space-7xl', barClass: 'w-sp-7xl', fixed: false },
];

/** Measures the rendered width of every demo bar (depends on the breakpoint). */
function useMeasuredWidths(): Record<string, number> {
  const [widths, setWidths] = useState<Record<string, number>>({});

  useEffect(() => {
    const update = () => {
      const next: Record<string, number> = {};
      for (const element of document.querySelectorAll<HTMLElement>('[data-spacing-bar]')) {
        next[element.dataset.spacingBar ?? ''] = Math.round(element.getBoundingClientRect().width);
      }
      setWidths(next);
    };
    // first measure after paint; then follow resizes
    const frame = requestAnimationFrame(update);
    window.addEventListener('resize', update);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', update);
    };
  }, []);

  return widths;
}

function SpacingRow({ token, width }: { token: SpacingToken; width: number | undefined }) {
  return (
    <div className="flex items-center gap-4">
      <div className="w-24 shrink-0">
        <div className="text-caption font-bold text-fg-primary">{token.name}</div>
        <div className="text-micro text-fg-muted">{token.cssVar}</div>
      </div>
      <div className="relative h-8 flex-1">
        <div className="absolute inset-0 rounded-md bg-sunken" />
        <div
          data-spacing-bar={token.name}
          className={`absolute top-0 left-0 h-full rounded-md bg-brand-primary ${token.barClass}`}
        />
      </div>
      <div className="w-40 shrink-0 text-right text-micro text-fg-muted">
        {width === undefined ? '…' : `${String(width)} px`}
        {token.fixed ? ' · fix' : ''}
      </div>
    </div>
  );
}

export default {
  title: 'shared/Design Tokens/Spacings',
  parameters: { layout: 'fullscreen' },
};

export const Scale = {
  render: () => <SpacingsScale />,
};

function SpacingsScale() {
  const widths = useMeasuredWidths();

  return (
    <div className="flex flex-col gap-6 p-8 font-sans">
      <div>
        <h2 className="mb-1 text-body-s font-bold text-fg-primary">Spacing</h2>
        <p className="max-w-3xl text-caption text-fg-secondary">
          Tokens live in <code>tokens/spacings.css</code> and work like regular Tailwind utilities:{' '}
          <code>p-sp-s</code>, <code>gap-sp-m</code>, <code>m-sp-1xl</code>, <code>w-sp-7xl</code>{' '}
          and so on. The scale is responsive: below <code>desktop-s</code> (1024 px) the mobile
          value applies, from 1024 px the desktop one. Tokens with the <code>-fix</code> suffix keep
          one value at both breakpoints. <code>auto</code> is not a token — auto margins come from
          Tailwind natively (<code>ml-auto</code>, etc.). Narrow the window — the values are
          recalculated.
        </p>
      </div>

      <div className="rounded-xl border border-line bg-surface p-6">
        <div className="mb-4 text-micro font-medium tracking-wider text-fg-muted uppercase">
          Scale — the live bar width equals the token value
        </div>
        <div className="flex flex-col gap-3">
          {spacingTokens.map((token) => (
            <SpacingRow key={token.name} token={token} width={widths[token.name]} />
          ))}
        </div>
      </div>
    </div>
  );
}
