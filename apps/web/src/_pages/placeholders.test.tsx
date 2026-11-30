import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { ResetPasswordPage } from './auth/reset-password';
import { NotificationSettingsPage } from './account/notifications';
import { AppearanceSettingsPage } from './account/appearance';
import { WorkspaceSettingsPage } from './workspace/settings';
import { ProjectMembersPage } from './project/members';

const pages = [
  ['ResetPasswordPage', ResetPasswordPage],
  ['NotificationSettingsPage', NotificationSettingsPage],
  ['AppearanceSettingsPage', AppearanceSettingsPage],
  ['WorkspaceSettingsPage', WorkspaceSettingsPage],
  ['ProjectMembersPage', ProjectMembersPage],
] as const;

describe('placeholder pages', () => {
  it.each(pages)('%s renders its stub heading', (_, Page) => {
    renderWithIntl(<Page />, { locale: 'ru' });
    expect(screen.getByRole('heading', { name: /Скоро здесь буд[еу]т/ })).toBeInTheDocument();
  });

  // The translated ones (UL-453); the rest follow with their areas.
  it.each(pages.slice(0, 3))('%s speaks English in English', (_, Page) => {
    renderWithIntl(<Page />, { locale: 'en' });
    expect(screen.getByRole('heading', { name: /coming soon/ })).toBeInTheDocument();
  });
});
