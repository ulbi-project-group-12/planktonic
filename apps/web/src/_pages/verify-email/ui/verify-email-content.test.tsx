import { StrictMode } from 'react';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { VerifyEmailContent } from './verify-email-content';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

// 32 random bytes as unpadded base64url — the shape the contract pins and the letter carries.
const VALID_TOKEN = 'Aa0' + 'a'.repeat(40);

function arriveWithHash(hash: string) {
  window.location.hash = hash;
}

describe('VerifyEmailContent', () => {
  it('shows the "confirm your email" screen without a token', async () => {
    arriveWithHash('');
    renderWithApi(<VerifyEmailContent />, { locale: 'ru' });

    expect(await screen.findByText('Подтвердите email')).toBeVisible();
  });

  it('switches to the link page when a token arrives in the fragment of this same page', async () => {
    arriveWithHash('');
    renderWithApi(<VerifyEmailContent />, { locale: 'ru' });
    await screen.findByText('Подтвердите email');

    act(() => {
      window.location.hash = `#${VALID_TOKEN}`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

    expect(await screen.findByRole('button', { name: 'Подтвердить' })).toBeVisible();
    expect(window.location.hash).toBe('');
  });

  it('shows the link page with a token in the fragment', async () => {
    arriveWithHash(`#${VALID_TOKEN}`);
    renderWithApi(<VerifyEmailContent />, { locale: 'ru' });

    expect(await screen.findByRole('button', { name: 'Подтвердить' })).toBeVisible();
  });

  it('drops the fragment from the address bar once read', async () => {
    arriveWithHash(`#${VALID_TOKEN}`);
    renderWithApi(<VerifyEmailContent />, { locale: 'ru' });

    await screen.findByRole('button', { name: 'Подтвердить' });
    expect(window.location.hash).toBe('');
  });

  it('keeps the token of the first read when StrictMode repeats the mount effect', async () => {
    arriveWithHash(`#${VALID_TOKEN}`);
    renderWithApi(
      <StrictMode>
        <VerifyEmailContent />
      </StrictMode>,
      { locale: 'ru' },
    );

    expect(await screen.findByRole('button', { name: 'Подтвердить' })).toBeVisible();
    expect(window.location.hash).toBe('');
  });

  it('returns to the resend screen when a dead link asks for a new letter', async () => {
    server.use(
      http.post('*/api/auth/verify-email', () =>
        HttpResponse.json(
          { statusCode: 410, code: 'auth.email_verification_invalid', message: 'Gone' },
          { status: 410 },
        ),
      ),
    );
    const user = userEvent.setup();
    arriveWithHash(`#${VALID_TOKEN}`);
    renderWithApi(<VerifyEmailContent />, { locale: 'ru' });

    await user.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await user.click(await screen.findByRole('button', { name: 'Запросить новую ссылку' }));

    expect(await screen.findByText('Подтвердите email')).toBeVisible();
    expect(screen.queryByText('Ссылка недействительна')).toBeNull();
  });

  it('treats a fragment that is not a token as no token', async () => {
    arriveWithHash('#not-a-token');
    renderWithApi(<VerifyEmailContent />, { locale: 'ru' });

    expect(await screen.findByText('Подтвердите email')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Подтвердить' })).toBeNull();
  });

  it('confirms the token when the button is pressed', async () => {
    let posted: unknown;
    server.use(
      http.post('*/api/auth/verify-email', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json({ status: 'confirmed' });
      }),
    );
    const user = userEvent.setup();
    arriveWithHash(`#${VALID_TOKEN}`);
    renderWithApi(<VerifyEmailContent />, { locale: 'ru' });

    await user.click(await screen.findByRole('button', { name: 'Подтвердить' }));

    expect(await screen.findByText('Email подтверждён')).toBeVisible();
    expect(posted).toEqual({ token: VALID_TOKEN });
  });
});
