'use client';

import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { Button, Dropdown, DropdownContent, DropdownItem, DropdownTrigger } from '@/shared/ui';
import { type Theme, useTheme } from '../model/use-theme';

const themeIcons: Record<Theme, typeof Sun> = { light: Sun, dark: Moon, system: Monitor };

export interface ThemeSwitcherLabels {
  trigger: string;
  light: string;
  dark: string;
  system: string;
}

// The app is Russian; the bilingual landing passes its own labels.
const defaultLabels: ThemeSwitcherLabels = {
  trigger: 'Тема оформления',
  light: 'Светлая',
  dark: 'Тёмная',
  system: 'Как в системе',
};

export function ThemeSwitcher({
  labels = defaultLabels,
}: Readonly<{ labels?: ThemeSwitcherLabels }>) {
  const { theme, setTheme } = useTheme();
  const themeOptions = (['light', 'dark', 'system'] as const).map((value) => ({
    value,
    label: labels[value],
    icon: themeIcons[value],
  }));
  const CurrentIcon = themeOptions.find((option) => option.value === theme)?.icon ?? Monitor;

  return (
    <Dropdown>
      <DropdownTrigger>
        <Button variant="secondary" size="icon" aria-label={labels.trigger}>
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
