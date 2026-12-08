import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BrandMark } from './brand-mark';

describe('BrandMark', () => {
  it('renders a decorative svg sized 32px by default', () => {
    const { container } = render(<BrandMark />);
    const svg = container.querySelector('svg');
    expect(svg).toHaveAttribute('data-slot', 'brand-mark');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveClass('size-8');
  });

  it('takes the size from className', () => {
    const { container } = render(<BrandMark className="size-10" />);
    expect(container.querySelector('svg')).toHaveClass('size-10');
    expect(container.querySelector('svg')).not.toHaveClass('size-8');
  });

  it('points the outline at its own light and dark gradients', () => {
    const { container } = render(<BrandMark />);
    const svg = container.querySelector('svg');
    const [light = '', dark = ''] = Array.from(
      container.querySelectorAll('linearGradient'),
      (g) => g.id,
    );
    expect(svg?.style.getPropertyValue('--brand-mark-light')).toBe(`url(#${light})`);
    expect(svg?.style.getPropertyValue('--brand-mark-dark')).toBe(`url(#${dark})`);
    expect(container.querySelector('path')).toHaveClass(
      'fill-(--brand-mark-light)',
      'dark:fill-(--brand-mark-dark)',
    );
  });

  it('gives every mark on a page distinct gradient ids', () => {
    const { container } = render(
      <>
        <BrandMark />
        <BrandMark />
      </>,
    );
    const ids = Array.from(container.querySelectorAll('linearGradient'), (g) => g.id);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
  });
});
