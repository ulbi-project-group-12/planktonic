import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getAuthMeQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import type { ProfileMe } from '../api/profile';
import { ProfileForm } from './profile-form';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const ada: ProfileMe = {
  id: '019a8f00-0000-7000-8000-000000000004',
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'Europe/Berlin',
  locale: 'ru',
  emailVerified: true,
};

function clearCookies() {
  for (const name of ['locale', 'profile_locale']) {
    document.cookie = `${name}=; Path=/; Max-Age=0`;
  }
}

beforeEach(() => {
  refresh.mockReset();
  clearCookies();
});

const nameInput = () => screen.getByLabelText('Имя');
const zoneTrigger = () => screen.getByRole('button', { name: 'Часовой пояс' });
const submitButton = () => screen.getByRole('button', { name: 'Сохранить' });

describe('ProfileForm', () => {
  it('sends the edited values to PATCH /api/users/me and writes the answer into the me cache', async () => {
    let patched: unknown;
    server.use(
      http.patch('*/api/users/me', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json({ ...ada, name: 'Vlad' });
      }),
    );
    const { queryClient } = renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    await user.clear(nameInput());
    await user.type(nameInput(), 'Vlad');
    await user.click(submitButton());

    await waitFor(() => {
      expect(patched).toMatchObject({ name: 'Vlad', tz: 'Europe/Berlin' });
    });
    // The header reads useAuthMe — the same key — so it shows the new name without a reload.
    expect(queryClient.getQueryData(getAuthMeQueryKey())).toMatchObject({ name: 'Vlad' });
    // The saved answer is the new baseline: nothing left to save.
    await waitFor(() => {
      expect(submitButton()).toBeDisabled();
    });
    expect(nameInput()).toHaveValue('Vlad');
  });

  it('picks a zone from the searchable IANA list and sends it', async () => {
    let patched: unknown;
    server.use(
      http.patch('*/api/users/me', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json({ ...ada, tz: 'Asia/Tokyo' });
      }),
    );
    renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    await user.click(zoneTrigger());
    await user.type(screen.getByLabelText('Поиск по списку'), 'tokyo');
    await user.click(screen.getByRole('option', { name: /^Asia\/Tokyo \(UTC\+9\)$/ }));
    await user.click(submitButton());

    await waitFor(() => {
      expect(patched).toEqual({ name: 'Ada', tz: 'Asia/Tokyo', locale: 'ru' });
    });
  });

  it('takes a refetched profile into untouched fields and keeps the edited ones', async () => {
    const { rerender } = renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    // Nothing edited: the name changed elsewhere replaces the shown one, the form stays clean.
    rerender(<ProfileForm initial={{ ...ada, name: 'Grace' }} />);
    await waitFor(() => {
      expect(nameInput()).toHaveValue('Grace');
    });
    expect(submitButton()).toBeDisabled();

    // The name is being edited: a refetch brings a new zone but must not drop the input.
    await user.clear(nameInput());
    await user.type(nameInput(), 'Vlad');
    rerender(<ProfileForm initial={{ ...ada, name: 'Grace', tz: 'Asia/Tokyo' }} />);
    await waitFor(() => {
      expect(zoneTrigger()).toHaveTextContent('Asia/Tokyo');
    });
    expect(nameInput()).toHaveValue('Vlad');
    expect(submitButton()).toBeEnabled();
  });

  it('follows a refetch again after a save: the saved field is no longer treated as edited', async () => {
    const patched: unknown[] = [];
    server.use(
      http.patch('*/api/users/me', async ({ request }) => {
        const body = (await request.json()) as Partial<ProfileMe>;
        patched.push(body);
        return HttpResponse.json({ ...ada, ...body });
      }),
    );
    const { rerender } = renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    await user.clear(nameInput());
    await user.type(nameInput(), 'Vlad');
    await user.click(submitButton());
    await waitFor(() => {
      expect(submitButton()).toBeDisabled();
    });
    expect(nameInput()).toHaveValue('Vlad');

    // The name is changed elsewhere after the save: the form must show it, not keep 'Vlad'.
    rerender(<ProfileForm initial={{ ...ada, name: 'Grace' }} />);
    await waitFor(() => {
      expect(nameInput()).toHaveValue('Grace');
    });

    await user.click(zoneTrigger());
    await user.type(screen.getByLabelText('Поиск по списку'), 'tokyo');
    await user.click(screen.getByRole('option', { name: /^Asia\/Tokyo/ }));
    await user.click(submitButton());
    await waitFor(() => {
      expect(patched).toHaveLength(2);
    });
    expect(patched[1]).toEqual({ name: 'Grace', tz: 'Asia/Tokyo', locale: 'ru' });
  });

  it('saves a new language and switches the page to it at once (UL-451)', async () => {
    let patched: unknown;
    server.use(
      http.patch('*/api/users/me', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json({ ...ada, locale: 'en' });
      }),
    );
    const { queryClient } = renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    expect(screen.getByText('На этом языке интерфейс и письма вам')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Язык' }));
    await user.click(screen.getByRole('option', { name: 'English' }));
    await user.click(submitButton());

    await waitFor(() => {
      expect(patched).toEqual({ name: 'Ada', tz: 'Europe/Berlin', locale: 'en' });
    });
    expect(queryClient.getQueryData(getAuthMeQueryKey())).toMatchObject({ locale: 'en' });
    // The server reads the saved language from these cookies; the page re-renders in it.
    expect(document.cookie).toContain('profile_locale=en');
    expect(document.cookie).toContain('locale=en');
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('starts an account without a saved language from the one on screen', async () => {
    let patched: unknown;
    server.use(
      http.patch('*/api/users/me', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json({ ...ada, name: 'Grace', locale: 'ru' });
      }),
    );
    renderWithApi(<ProfileForm initial={{ ...ada, locale: null }} />, { locale: 'ru' });
    const user = userEvent.setup();

    expect(screen.getByRole('button', { name: 'Язык' })).toHaveTextContent('Русский');
    await user.clear(nameInput());
    await user.type(nameInput(), 'Grace');
    await user.click(submitButton());
    await waitFor(() => {
      expect(patched).toEqual({ name: 'Grace', tz: 'Europe/Berlin', locale: 'ru' });
    });
    // Saved in the language already on screen: cookies mirror it, no re-render needed.
    await waitFor(() => {
      expect(document.cookie).toContain('profile_locale=ru');
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('falls back to the browser zone when the profile has none', () => {
    renderWithApi(
      <ProfileForm
        initial={{
          id: ada.id,
          name: ada.name,
          email: ada.email,
          locale: 'ru',
          emailVerified: true,
        }}
      />,
      { locale: 'ru' },
    );

    expect(zoneTrigger()).toHaveTextContent(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it('holds the name to the registration limits without a request', async () => {
    let patched: unknown;
    server.use(
      http.patch('*/api/users/me', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json(ada);
      }),
    );
    renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    await user.clear(nameInput());
    await user.type(nameInput(), 'A');
    await user.click(submitButton());
    expect(await screen.findByText('Имя — от 2 до 15 символов')).toBeInTheDocument();

    await user.clear(nameInput());
    await user.type(nameInput(), 'A'.repeat(16));
    await user.click(submitButton());
    expect(await screen.findByText('Имя — не длиннее 15 символов')).toBeInTheDocument();
    expect(patched).toBeUndefined();
  });

  it('keeps submit disabled until the form is dirty', async () => {
    renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    expect(submitButton()).toBeDisabled();
    await user.type(nameInput(), 'a');
    expect(submitButton()).toBeEnabled();
  });

  it('puts a server issue under its field and keeps the form filled', async () => {
    server.use(
      http.patch('*/api/users/me', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            message: 'Validation failed',
            issues: [{ path: 'name', message: 'Это имя уже занято' }],
          },
          { status: 400 },
        ),
      ),
    );
    renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    await user.type(nameInput(), 'x');
    await user.click(submitButton());

    expect(await screen.findByText('Это имя уже занято')).toBeInTheDocument();
    expect(nameInput()).toHaveValue('Adax');
  });

  it('blocks an empty name on the client without a request', async () => {
    let patched: unknown;
    server.use(
      http.patch('*/api/users/me', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json(ada);
      }),
    );
    renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    await user.clear(nameInput());
    await user.click(submitButton());

    expect(await screen.findByText('Введите имя')).toBeInTheDocument();
    expect(patched).toBeUndefined();
  });

  it('shows a banner when the server answers without issues', async () => {
    server.use(
      http.patch('*/api/users/me', () =>
        HttpResponse.json({ statusCode: 500, message: 'Internal Server Error' }, { status: 500 }),
      ),
    );
    renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();

    await user.type(nameInput(), 'x');
    await user.click(submitButton());

    expect(
      await screen.findByText('Сервер ответил ошибкой. Попробуйте ещё раз чуть позже.'),
    ).toBeInTheDocument();
  });
});

describe('ProfileForm in English', () => {
  it('labels the fields and explains validation errors in English', async () => {
    renderWithApi(<ProfileForm initial={ada} />, { locale: 'en' });
    const user = userEvent.setup();

    expect(screen.getByRole('button', { name: 'Time zone' })).toBeVisible();
    await user.clear(screen.getByLabelText('Name'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Enter your name')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Name'), 'A');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Name must be 2 to 15 characters')).toBeInTheDocument();
  });

  it('shows a network failure in English', async () => {
    server.use(http.patch('*/api/users/me', () => HttpResponse.error()));
    renderWithApi(<ProfileForm initial={ada} />, { locale: 'en' });
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('Name'), 'x');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Couldn’t save your profile')).toBeVisible();
    expect(screen.getByText('Check your internet connection and try again.')).toBeVisible();
  });
});

describe('ProfileForm answered after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('writes nothing and says nothing %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const held = holdAnswer(() => HttpResponse.json({ ...ada, name: 'Vlad' }));
    server.use(http.patch('*/api/users/me', held.handler));
    const { queryClient } = renderWithApi(<ProfileForm initial={ada} />, { locale: 'ru' });
    const user = userEvent.setup();
    await user.clear(nameInput());
    await user.type(nameInput(), 'Vlad');
    await user.click(submitButton());
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(queryClient.getQueryData(getAuthMeQueryKey())).toBeUndefined();
    expect(document.cookie).not.toContain('locale=ru');
    expect(toast).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});
