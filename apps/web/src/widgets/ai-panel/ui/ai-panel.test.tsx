import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import { AiPanel } from './ai-panel';

describe('AiPanel', () => {
  it('opens a labelled panel on the question field and gives the focus back', async () => {
    const user = userEvent.setup();
    renderWithApi(<AiPanel workspaceSlug="team" />);
    const button = screen.getByRole('button', { name: 'AI assistant' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(button);
    expect(screen.getByRole('dialog')).toHaveAccessibleName('AI assistant');
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'Question' })).toHaveFocus();
    });

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('speaks Russian', async () => {
    renderWithApi(<AiPanel workspaceSlug="team" />, { locale: 'ru' });
    await userEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('dialog').textContent).toContain('Вопрос');
  });
});
