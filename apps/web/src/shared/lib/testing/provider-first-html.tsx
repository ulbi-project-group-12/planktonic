import { QueryClientProvider } from '@tanstack/react-query';
import { act } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { SetupServer } from 'msw/node';
import type { ReactElement } from 'react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { createQueryClient } from '@/shared/api';
import type { SignInProviders } from '@/shared/config';
import { IntlTestProvider } from './index';

const SEL = '[data-testid="google-sign-in"],button.bg-black,a[href*="apple"],a[href*="policies"]';

/** Registers SSR and hydrateRoot tests for a page's providers prop (UL-749). */
export function providerFirstHtmlTests(s: SetupServer, page: (p: SignInProviders) => ReactElement) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  it.each([false, true])('SSR and hydration with on=%j', async (on) => {
    const body = { nonce: 'n'.repeat(43), webClientId: 'id', webRedirectUri: location.origin };
    const onNonce = vi.fn(() => HttpResponse.json(body));
    s.use(http.post('*/api/auth/:kind/nonce', onNonce));
    const client = createQueryClient({ retry: false });
    const ui = (
      <IntlTestProvider locale="en">
        <QueryClientProvider client={client}>{page({ google: on, apple: on })}</QueryClientProvider>
      </IntlTestProvider>
    );
    const container = document.body.appendChild(document.createElement('div'));
    container.innerHTML = renderToString(ui);
    expect(container.querySelectorAll(SEL)).toHaveLength(on ? 4 : 0);
    let root: Root | undefined;
    const onRecoverableError = vi.fn();
    act(() => {
      root = hydrateRoot(container, ui, { onRecoverableError });
    });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(container.querySelectorAll(SEL)).toHaveLength(on ? 4 : 0);
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(onNonce).toHaveBeenCalledTimes(on ? 2 : 0);
    act(() => root?.unmount());
    container.remove();
  });
}
