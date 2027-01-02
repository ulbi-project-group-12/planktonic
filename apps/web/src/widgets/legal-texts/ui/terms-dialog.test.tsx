import { screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { TERMS_VERSION } from '@app/contracts';
import { renderWithApi } from '@/shared/lib/testing';
import { TermsDialog } from './terms-dialog';

it.each([
  ['en', 'Version'],
  ['ru', 'Версия'],
] as const)('shows the version that a consent stores (%s, UL-759)', (locale, word) => {
  renderWithApi(<TermsDialog isShown onClose={vi.fn()} onAccept={vi.fn()} />, { locale });

  expect(screen.getByText((text) => text.startsWith(`${word} ${TERMS_VERSION} ·`))).toBeVisible();
});
