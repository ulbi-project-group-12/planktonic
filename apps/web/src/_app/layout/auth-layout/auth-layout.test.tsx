import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { AuthLayout } from './auth-layout';

describe('AuthLayout', () => {
  it('has no language switcher', () => {
    renderWithIntl(
      <AuthLayout>
        <main />
      </AuthLayout>,
    );

    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Language' })).not.toBeInTheDocument();
  });
});
