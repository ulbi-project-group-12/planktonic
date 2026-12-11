import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import {
  dismissIosInstallHint,
  INSTALL_HINT_DISMISSED_KEY,
  resetIosInstallHintForTests,
} from '../model/install-hint';
import { IosInstallHint } from './ios-install-hint';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const DESKTOP_CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

function device(userAgent: string, { standalone = false } = {}) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: standalone && query === '(display-mode: standalone)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }) as unknown as MediaQueryList,
  );
}

const hint = () => screen.queryByText(`Install ${PRODUCT_DISPLAY_NAME} on your home screen`);

describe('IosInstallHint', () => {
  beforeEach(() => {
    localStorage.clear();
    resetIosInstallHintForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('tells an iPhone visitor in the browser how to add the app to the home screen', () => {
    device(IPHONE);
    renderWithIntl(<IosInstallHint />);

    expect(hint()).toBeInTheDocument();
    expect(screen.getByText(/Tap Share, then “Add to Home Screen”/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('speaks Russian for a Russian visitor', () => {
    device(IPHONE);
    renderWithIntl(<IosInstallHint />, { locale: 'ru' });

    expect(
      screen.getByText(`Установите ${PRODUCT_DISPLAY_NAME} на экран «Домой»`),
    ).toBeInTheDocument();
  });

  it('stays hidden in the installed app', () => {
    device(IPHONE, { standalone: true });
    renderWithIntl(<IosInstallHint />);

    expect(hint()).not.toBeInTheDocument();
  });

  it('stays hidden off iOS, where the browser offers installation itself', () => {
    device(DESKTOP_CHROME);
    renderWithIntl(<IosInstallHint />);

    expect(hint()).not.toBeInTheDocument();
  });

  it('closes for good once the visitor dismisses it', async () => {
    device(IPHONE);
    const { unmount } = renderWithIntl(<IosInstallHint />);

    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(hint()).not.toBeInTheDocument();
    expect(localStorage.getItem(INSTALL_HINT_DISMISSED_KEY)).toBe('1');

    unmount();
    resetIosInstallHintForTests();
    renderWithIntl(<IosInstallHint />);
    expect(hint()).not.toBeInTheDocument();
  });

  it('hides when another part of the app dismisses it', () => {
    device(IPHONE);
    renderWithIntl(<IosInstallHint />);

    act(() => {
      dismissIosInstallHint();
    });
    expect(hint()).not.toBeInTheDocument();
  });
});
