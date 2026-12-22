import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { getAdminModeQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { AdminModePage } from './admin-mode-page';

describe('a code accepted after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes no mode %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const held = holdAnswer(() =>
      HttpResponse.json({ active: true, expiresAt: '2026-12-25T10:00:00.000Z' }),
    );
    server.use(http.post('*/api/admin/mode', held.handler));
    const { queryClient } = renderWithApi(<AdminModePage />);
    const cancel = vi.spyOn(queryClient, 'cancelQueries');
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox'), '123456{Enter}');
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(queryClient.getQueryData(getAdminModeQueryKey())).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();
  });
});
