import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { RenderOptions, RenderResult } from '@testing-library/react';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import type { ReactElement, ReactNode } from 'react';
import { createQueryClient } from '../../api';
import { formats, type Locale } from '../../i18n';
import { messages } from '../../i18n/messages';
import { TooltipProvider } from '../../ui/tooltip';

export { providerFirstHtmlTests } from './provider-first-html';

/**
 * Test-only: a server-side `getTranslations` stand-in for one locale, for mocking
 * `next-intl/server` in tests of server components and metadata.
 */
export function translatorFor(locale: Locale, namespace?: string) {
  return createTranslator({ locale, messages: messages[locale], namespace: namespace as never });
}

/** The i18n provider the root layout gives the app, for one locale, with UTC dates. */
export function IntlTestProvider({
  locale = 'en',
  children,
}: Readonly<{ locale?: Locale; children: ReactNode }>) {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={messages[locale]}
      formats={formats}
      timeZone="UTC"
    >
      {children}
    </NextIntlClientProvider>
  );
}

export interface RenderWithIntlOptions extends Omit<RenderOptions, 'wrapper'> {
  /** The UI language. Default: English, the app's default. */
  locale?: Locale;
}

/** Test-only: renders `ui` with translations and formats in `locale`. */
export function renderWithIntl(
  ui: ReactElement,
  { locale = 'en', ...options }: RenderWithIntlOptions = {},
): RenderResult {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <IntlTestProvider locale={locale}>
      <TooltipProvider>{children}</TooltipProvider>
    </IntlTestProvider>
  );
  return render(ui, { ...options, wrapper });
}

export interface RenderWithApiOptions extends RenderWithIntlOptions {
  /** A client prepared by the test, for example with `setQueryData`. Default: a fresh one. */
  queryClient?: QueryClient;
}

/**
 * Test-only (ESLint forbids importing it elsewhere): renders `ui` inside a QueryClient with
 * retries off, so every test starts with an empty cache and an error state shows at once,
 * and inside the i18n provider (`locale`, English by default).
 * Requests go to the MSW server from vitest.setup.ts. Returns the client for cache assertions.
 */
export function renderWithApi(
  ui: ReactElement,
  {
    queryClient = createQueryClient({ retry: false }),
    locale = 'en',
    ...options
  }: RenderWithApiOptions = {},
): RenderResult & { queryClient: QueryClient } {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <IntlTestProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    </IntlTestProvider>
  );
  return Object.assign(render(ui, { ...options, wrapper }), { queryClient });
}

export {
  holdAnswer,
  holdCancelQueries,
  leaveFromAnotherTab,
  startTestSession,
  testRefreshOutage,
} from './late-answer';

export { goOffline } from './offline';

export { holdExitAnimation } from './exit-animation';

export { openReconnectingList, reconnectTests, resetReconnectsAround } from './reconnect';

export {
  addVisibilityStyles,
  isInView,
  openReconnectingPage,
  seededRandom,
  sees,
  wait,
} from './reconnecting-page';
