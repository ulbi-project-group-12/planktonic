import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { Decorator, Preview } from '@storybook/nextjs-vite';
import { NextIntlClientProvider } from 'next-intl';
// Tailwind 4 + the design tokens: the same globals the root layout loads.
import '../src/_app/styles/globals.css';
import { createQueryClient } from '../src/shared/api';
import { formats, isLocale, localeName, LOCALES } from '../src/shared/i18n';
import { messages } from '../src/shared/i18n/messages';
import { TooltipProvider } from '../src/shared/ui/tooltip';

const ApiDecorator: Decorator = (Story) => {
  const [client] = useState(() => createQueryClient({ retry: false }));
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    </QueryClientProvider>
  );
};

/** The root layout's i18n provider, in the toolbar's language (UL-450). */
const IntlDecorator: Decorator = (Story, context) => {
  const locale = isLocale(context.globals.locale) ? context.globals.locale : 'en';
  return (
    <NextIntlClientProvider
      key={locale}
      locale={locale}
      messages={messages[locale]}
      formats={formats}
      timeZone="UTC"
    >
      <Story />
    </NextIntlClientProvider>
  );
};

/** Applies the toolbar theme to the whole canvas — portals (modal, dropdown, select,
 * tooltip) render into body, so the .dark class belongs on documentElement. */
const ThemeDecorator: Decorator = (Story, context) => {
  const dark = context.globals.theme === 'dark';

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    // As the app does (features/theme-switch): native controls follow the theme.
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    document.body.style.backgroundColor = dark ? 'var(--bg-app)' : '';
    return () => {
      document.documentElement.classList.remove('dark');
      document.documentElement.style.colorScheme = '';
      document.body.style.backgroundColor = '';
    };
  }, [dark]);

  return <Story />;
};

const preview: Preview = {
  parameters: {
    layout: 'centered',
    a11y: {
      // Stories render fragments of UI, not pages — the real app provides the landmarks
      // and the h1, so these page-level rules cannot pass inside the canvas by design.
      config: {
        rules: [
          { id: 'landmark-one-main', enabled: false },
          { id: 'page-has-heading-one', enabled: false },
        ],
      },
    },
  },
  globalTypes: {
    theme: {
      description: 'Global theme for all stories',
      toolbar: {
        title: 'Theme',
        icon: 'mirror',
        items: [
          { value: 'light', title: 'Light', icon: 'sun' },
          { value: 'dark', title: 'Dark', icon: 'moon' },
        ],
        dynamicTitle: true,
      },
    },
    locale: {
      description: 'UI language for all stories',
      toolbar: {
        title: 'Language',
        icon: 'globe',
        items: LOCALES.map((locale) => ({ value: locale, title: localeName(locale) })),
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: {
    theme: 'light',
    locale: 'en',
  },
  decorators: [ThemeDecorator, ApiDecorator, IntlDecorator],
};

export default preview;
