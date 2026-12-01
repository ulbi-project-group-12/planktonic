'use client';

import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button, Dropdown, DropdownContent, DropdownItem, DropdownTrigger } from '@/shared/ui';
import { type Theme, useTheme } from '../model/use-theme';

const themeIcons: Record<Theme, typeof Sun> = { light: Sun, dark: Moon, system: Monitor };

/** Light / dark / system, labelled in the request's language (`layout.themeSwitcher`). */
export function ThemeSwitcher() {
  const t = useTranslations('layout.themeSwitcher');
  const { theme, setTheme } = useTheme();
  const themeOptions = (['light', 'dark', 'system'] as const).map((value) => ({
    value,
    label: t(value),
    icon: themeIcons[value],
  }));
  const CurrentIcon = themeOptions.find((option) => option.value === theme)?.icon ?? Monitor;

  return (
    <Dropdown>
      <DropdownTrigger>
        <Button variant="secondary" size="icon" aria-label={t('trigger')}>
          <CurrentIcon className="size-5" />
        </Button>
      </DropdownTrigger>
      <DropdownContent align="end" className="w-44">
        {themeOptions.map((option) => (
          <DropdownItem
            key={option.value}
            // The check icon is visual only; this tells assistive tech which theme is active.
            aria-current={theme === option.value ? 'true' : undefined}
            onClick={() => {
              setTheme(option.value);
            }}
            className="justify-between"
          >
            <span className="flex items-center gap-2">
              <option.icon className="size-4" />
              {option.label}
            </span>
            {theme === option.value ? <Check className="size-4 text-brand-primary" /> : null}
          </DropdownItem>
        ))}
      </DropdownContent>
    </Dropdown>
  );
}
