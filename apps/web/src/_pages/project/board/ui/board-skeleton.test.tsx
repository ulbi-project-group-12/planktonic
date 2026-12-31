import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import { BoardSkeleton } from './board-skeleton';

describe('BoardSkeleton (UL-302)', () => {
  it.each([
    ['en', 'Reset'],
    ['ru', 'Сбросить'],
  ] as const)('keeps the width of «Reset» in %s, out of reach', (locale, label) => {
    renderWithApi(<BoardSkeleton />, { locale });
    const place = screen.getByText(label).closest('button');
    expect(place).toHaveClass('invisible');
    expect(place).toHaveAttribute('aria-hidden', 'true');
    expect(place).toHaveAttribute('tabindex', '-1');
  });
});
