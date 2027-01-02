import { PRODUCT_SLUG } from '@app/config/product';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { clearPendingInvite, savePendingInvite } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { PRIVACY_POLICY_VERSION, TERMS_VERSION } from '@app/contracts';
import { RegisterForm } from './register-form';

const push = vi.fn();

// Radix renders a hidden native checkbox inside a <form> and sizes it with ResizeObserver,
// which jsdom lacks.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}));

const PASSWORD = 'correct-horse-battery';
const PROJECT_REPOSITORY_URL = `https://github.com/ulbi-project-group-12/${PRODUCT_SLUG}`;

async function fill(user: UserEvent, overrides: Partial<Record<string, string>> = {}) {
  const values = {
    name: 'Ada',
    email: 'ada@example.com',
    password: PASSWORD,
    confirm: PASSWORD,
    terms: 'yes',
    ...overrides,
  };
  if (values.name) await user.type(screen.getByLabelText(/Имя/), values.name);
  if (values.email) await user.type(screen.getByLabelText(/Email/), values.email);
  if (values.password) await user.type(screen.getByLabelText(/^Пароль/), values.password);
  if (values.confirm) await user.type(screen.getByLabelText(/Повторите пароль/), values.confirm);
  if (values.terms !== 'no') await user.click(screen.getByRole('checkbox', { name: /условиями/ }));
}

const CONSENT_NAME =
  'I agree to the terms of use and to the processing of my data under the privacy policy';

const submit = () => screen.getByRole('button', { name: 'Создать аккаунт' });

describe('RegisterForm', () => {
  beforeEach(() => {
    push.mockClear();
  });

  it.each([
    { next: undefined, destination: '/login' },
    { next: '/invite/example-token', destination: '/login?next=%2Finvite%2Fexample-token' },
    { next: '//external.example/invite', destination: '/login' },
  ])('registers and goes to $destination', async ({ next, destination }) => {
    let posted: unknown;
    server.use(
      http.post('*/api/auth/register', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json(
          { id: '0190a8a4-0000-7000-8000-000000000000', name: 'Ada', email: 'ada@example.com' },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm next={next} />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    await waitFor(() => {
      expect(push).toHaveBeenCalledWith(destination);
    });
    expect(posted).toEqual({
      name: 'Ada',
      email: 'ada@example.com',
      password: PASSWORD,
      confirmPassword: PASSWORD,
      consent: { privacyPolicyVersion: PRIVACY_POLICY_VERSION, termsVersion: TERMS_VERSION },
    });
  });

  it('names both texts in the checkbox and lets the keyboard read them without ticking it', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'en' });
    const checkbox = screen.getByRole('checkbox', { name: CONSENT_NAME });
    const policy = screen.getByRole('link', { name: 'privacy policy' });
    expect(policy).toHaveAttribute('href', '/privacy');
    expect(policy).toHaveAttribute('target', '_blank');

    checkbox.focus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'terms of use' })).toHaveFocus();
    await user.tab();
    expect(policy).toHaveFocus();
    await user.click(policy);

    expect(checkbox).not.toBeChecked();
  });

  it('says in the terms dialog that its button accepts the policy too', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'en' });

    await user.click(screen.getByRole('button', { name: 'terms of use' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Accept terms and policy' })).toBeVisible();
    expect(within(dialog).getByRole('link', { name: 'privacy policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
  });

  it('toggles each password visibility independently', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    const password = screen.getByLabelText(/^Пароль/);
    expect(password).toHaveAccessibleDescription('Не короче 15 символов');
    const confirm = screen.getByLabelText(/Повторите пароль/);
    await user.type(password, PASSWORD);
    await user.type(confirm, PASSWORD);
    expect(password).toHaveAttribute('type', 'password');
    expect(confirm).toHaveAttribute('type', 'password');

    await user.click(screen.getByRole('button', { name: 'Показать пароль' }));
    expect(password).toHaveAttribute('type', 'text');
    expect(password).toHaveValue(PASSWORD);
    expect(confirm).toHaveAttribute('type', 'password');

    await user.click(screen.getByRole('button', { name: 'Показать повтор пароля' }));
    expect(confirm).toHaveAttribute('type', 'text');
    expect(confirm).toHaveValue(PASSWORD);

    await user.click(screen.getByRole('button', { name: 'Скрыть пароль' }));
    await user.click(screen.getByRole('button', { name: 'Скрыть повтор пароля' }));
    expect(password).toHaveAttribute('type', 'password');
    expect(confirm).toHaveAttribute('type', 'password');
  });

  it('validates with the contract schema and does not submit', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/register', () => {
        posts += 1;
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user, { name: 'A', email: 'not-an-email', password: 'short', confirm: 'other' });
    await user.click(submit());

    expect(await screen.findByText('Имя — от 2 до 15 символов')).toBeVisible();
    expect(screen.getByText('Введите корректный email')).toBeVisible();
    expect(screen.getByText('Пароль — не короче 15 символов')).toBeVisible();
    // The hint gives the real rule and steps aside for the error, which repeats it.
    expect(screen.getByLabelText(/^Пароль/)).toHaveAccessibleDescription(
      'Пароль — не короче 15 символов',
    );
    expect(screen.getByText('Пароли не совпадают')).toBeVisible();
    expect(posts).toBe(0);
    expect(push).not.toHaveBeenCalled();
  });

  it('keeps submit disabled until the terms are accepted', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/register', () => {
        posts += 1;
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user, { terms: 'no' });
    expect(submit()).toBeDisabled();
    expect(posts).toBe(0);
    expect(
      screen.queryByText('Нужно согласие с условиями использования и политикой конфиденциальности'),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: /условиями/ }));
    expect(submit()).toBeEnabled();
  });

  it('shows "email taken" on the email field and focuses it', async () => {
    server.use(
      http.post('*/api/auth/register', () =>
        HttpResponse.json(
          {
            statusCode: 409,
            message: 'Email is already registered',
            error: 'Conflict',
            issues: [{ path: 'email', message: 'Email is already registered' }],
          },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    expect(await screen.findByText(/Этот email уже зарегистрирован/)).toBeVisible();
    expect(screen.getByLabelText(/Email/)).toHaveFocus();
    expect(push).not.toHaveBeenCalled();
  });

  it('puts a weak-password issue of a 400 next to the password field', async () => {
    server.use(
      http.post('*/api/auth/register', () =>
        HttpResponse.json(
          {
            statusCode: 400,
            message: 'Validation failed',
            issues: [{ path: 'password', message: 'Пароль слишком простой' }],
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    expect(await screen.findByText('Пароль слишком простой')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not blame the network when the server answers with an error', async () => {
    server.use(
      http.post('*/api/auth/register', () =>
        HttpResponse.json({ statusCode: 500, message: 'Internal server error' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('Сервер ответил ошибкой');
    expect(banner).not.toHaveTextContent('подключение к сети');
  });

  it('sends the invitation this browser keeps (UL-962)', async () => {
    let posted: unknown;
    server.use(
      http.post('*/api/auth/register', async ({ request }) => {
        posted = await request.json();
        return HttpResponse.json(
          { id: 'id', name: 'Ada', email: 'ada@example.com' },
          { status: 201 },
        );
      }),
    );
    savePendingInvite('invite-token-0123456789');
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    await waitFor(() => {
      expect(posted).toMatchObject({ inviteToken: 'invite-token-0123456789' });
    });
    clearPendingInvite();
  });

  it.each([
    [403, 'auth.registration_closed', 'Регистрация закрыта'],
    [403, 'auth.registration_invite_required', 'Регистрация только по приглашению'],
    [503, 'service.unavailable', 'Сервис временно недоступен'],
  ])(
    'explains a refused registration and keeps what was typed: %s %s',
    async (status, code, text) => {
      server.use(
        http.post('*/api/auth/register', () =>
          HttpResponse.json({ statusCode: status, code, message: 'x', error: 'x' }, { status }),
        ),
      );
      const user = userEvent.setup();
      renderWithApi(<RegisterForm />, { locale: 'ru' });

      await fill(user);
      await user.click(submit());

      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      expect(screen.getByLabelText(/Email/)).toHaveValue('ada@example.com');
      expect(screen.getByLabelText(/^Пароль/)).toHaveValue(PASSWORD);
      expect(screen.getByRole('checkbox', { name: /условиями/ })).toBeChecked();
    },
  );

  it('puts a refused email domain next to the email (UL-962)', async () => {
    server.use(
      http.post('*/api/auth/register', () =>
        HttpResponse.json(
          { statusCode: 403, code: 'auth.email_domain_not_allowed', message: 'x', error: 'x' },
          { status: 403 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    expect(await screen.findByText(/этого почтового домена/)).toBeVisible();
    expect(screen.getByLabelText(/Email/)).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a banner on a network error and keeps the entered values', async () => {
    server.use(http.post('*/api/auth/register', () => HttpResponse.error()));
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось зарегистрироваться');
    expect(screen.getByLabelText(/Email/)).toHaveValue('ada@example.com');
    expect(push).not.toHaveBeenCalled();
  });

  it('does not show "email taken" next to an address typed during the request', async () => {
    let release: () => void = () => {};
    const received = new Promise<void>((entered) => {
      server.use(
        http.post('*/api/auth/register', async () => {
          await new Promise<void>((resolve) => {
            release = resolve;
            entered();
          });
          return HttpResponse.json(
            {
              statusCode: 409,
              message: 'Email is already in use',
              issues: [{ path: 'email', message: 'Email is already in use' }],
            },
            { status: 409 },
          );
        }),
      );
    });
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());
    await received;
    await user.type(screen.getByLabelText(/Email/), '.org');
    release();

    await waitFor(() => {
      expect(submit()).toBeEnabled();
    });
    expect(screen.queryByText(/Этот email уже зарегистрирован/)).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Email/)).toHaveValue('ada@example.com.org');
    expect(push).not.toHaveBeenCalled();
  });

  it('disables the submit while the request is in flight', async () => {
    let release: () => void = () => {};
    // Resolves once the handler holds the request: only then does `release` let it through.
    let entered: () => void = () => {};
    const received = new Promise<void>((resolve) => {
      entered = resolve;
    });
    server.use(
      http.post('*/api/auth/register', async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
          entered();
        });
        return HttpResponse.json(
          { id: '0190a8a4-0000-7000-8000-000000000000', name: 'Ada', email: 'ada@example.com' },
          { status: 201 },
        );
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user);
    await user.click(submit());

    await waitFor(() => {
      expect(submit()).toBeDisabled();
    });
    await received;
    release();
    await waitFor(() => {
      expect(push).toHaveBeenCalledWith('/login');
    });
  });

  const termsLink = () => screen.getByRole('button', { name: /условиями/ });
  const termsDialog = () => screen.getByRole('dialog');
  const termsDialogQuery = () => screen.queryByRole('dialog');
  const acceptButton = () => screen.getByRole('button', { name: 'Принимаю условия и политику' });
  const closeButton = () => {
    const button = screen
      .getAllByRole('button', { name: 'Закрыть' })
      .find((element) => element.textContent === 'Закрыть');
    expect(button).toBeDefined();
    return button!;
  };
  const termsCheckbox = () => screen.getByRole('checkbox', { name: /условиями/ });

  it('opens the terms dialog without toggling the checkbox or submitting the form', async () => {
    let posts = 0;
    server.use(
      http.post('*/api/auth/register', () => {
        posts += 1;
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user, { terms: 'no' });
    const checkbox = termsCheckbox();
    const submitButton = submit();
    expect(checkbox).not.toBeChecked();
    expect(submitButton).toBeDisabled();

    await user.click(termsLink());

    expect(termsDialog()).toBeInTheDocument();
    expect(checkbox).not.toBeChecked();
    expect(submitButton).toBeDisabled();
    expect(posts).toBe(0);
    expect(push).not.toHaveBeenCalled();
    expect(
      screen.queryByText('Нужно согласие с условиями использования и политикой конфиденциальности'),
    ).not.toBeInTheDocument();
  });

  it('shows all eight sections of the terms of use in the dialog', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await user.click(termsLink());

    expect(termsDialog()).toHaveAccessibleName('Условия использования');
    expect(screen.getByText('Версия 1.1 · вступает в силу 1 января 2027 г.')).toBeVisible();
    expect(screen.getByText(/Оператором сервиса является сообщество участников/)).toBeVisible();
    expect(screen.getByText(/не выбирают конкретную юрисдикцию/)).toBeVisible();
    const repository = screen.getByRole('link', { name: 'репозиторий проекта' });
    expect(repository).toHaveAttribute('href', PROJECT_REPOSITORY_URL);
    expect(repository).toHaveAttribute('target', '_blank');
    expect(
      screen.getByRole('heading', { name: '1. Назначение и возможности сервиса' }),
    ).toBeVisible();
    expect(screen.getByRole('heading', { name: '2. Аккаунт и безопасность' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '3. Допустимое использование' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '4. Пользовательский контент' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '5. Сторонние интеграции' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '6. Ограничение доступа' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '7. Изменение условий' })).toBeVisible();
    expect(
      screen.getByRole('heading', { name: '8. Прекращение использования и удаление аккаунта' }),
    ).toBeVisible();

    const items = within(termsDialog()).getAllByRole('listitem');
    expect(items).toHaveLength(6);
    expect(items[0]).toHaveTextContent('нарушать применимое законодательство');
    expect(items[1]).toHaveTextContent('вредный или оскорбительный контент');
    expect(items[5]).toHaveTextContent('публиковать чужие персональные данные');

    expect(screen.getByText(/Контент, созданный совместно/)).toBeVisible();
    expect(screen.getByText(/направив запрос через репозиторий проекта/)).toBeVisible();
    expect(screen.getByText(/Обращения в репозитории видны всем/)).toBeVisible();
  });

  it('closes without accepting when clicking "Закрыть"', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user, { terms: 'no' });
    await user.click(termsLink());
    await user.click(closeButton());
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());

    expect(termsCheckbox()).not.toBeChecked();
    expect(submit()).toBeDisabled();
  });

  it('accepts the terms and preserves form values when clicking "Принимаю условия"', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user, { terms: 'no' });
    await user.click(termsLink());
    await user.click(acceptButton());
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());

    expect(screen.getByLabelText(/Имя/)).toHaveValue('Ada');
    expect(screen.getByLabelText(/Email/)).toHaveValue('ada@example.com');
    expect(screen.getByLabelText(/^Пароль/)).toHaveValue(PASSWORD);
    expect(screen.getByLabelText(/Повторите пароль/)).toHaveValue(PASSWORD);
    expect(termsCheckbox()).toBeChecked();
    expect(submit()).toBeEnabled();
  });

  it('preserves an unchecked checkbox when closing the dialog by Escape or overlay click', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await fill(user, { terms: 'no' });
    await user.click(termsLink());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());
    expect(termsCheckbox()).not.toBeChecked();

    await user.click(termsLink());
    const overlay = document.querySelector('[data-slot="modal-overlay"]');
    expect(overlay).toBeTruthy();
    await user.click(overlay!);
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());
    expect(termsCheckbox()).not.toBeChecked();
  });

  it('closes the dialog by the accept action, Escape and overlay click, returning focus to the terms link', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    await user.click(termsLink());
    expect(termsDialog()).toBeInTheDocument();
    await user.click(acceptButton());
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());
    await waitFor(() => expect(termsLink()).toHaveFocus());
    expect(termsCheckbox()).toBeChecked();

    await user.click(termsLink());
    await user.keyboard('{Escape}');
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());
    await waitFor(() => expect(termsLink()).toHaveFocus());
    expect(termsCheckbox()).toBeChecked();

    await user.click(termsLink());
    const overlay = document.querySelector('[data-slot="modal-overlay"]');
    expect(overlay).toBeTruthy();
    await user.click(overlay!);
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());
    await waitFor(() => expect(termsLink()).toHaveFocus());
    expect(termsCheckbox()).toBeChecked();
  });

  it('opens the terms dialog with Enter or Space without toggling the checkbox', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'ru' });

    termsLink().focus();
    expect(termsCheckbox()).not.toBeChecked();
    await user.keyboard('{Enter}');
    expect(termsDialog()).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());
    expect(termsCheckbox()).not.toBeChecked();

    termsLink().focus();
    await user.keyboard(' ');
    expect(termsDialog()).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(termsDialogQuery()).not.toBeInTheDocument());
    expect(termsCheckbox()).not.toBeChecked();
  });
});

describe('in English', () => {
  it('labels the form and explains every error in English', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'en' });

    expect(screen.getByLabelText('Name')).toHaveAttribute('placeholder', 'Ada Lovelace');
    const password = screen.getByLabelText(/^Password/);
    expect(password).toHaveAccessibleDescription('At least 15 characters');
    expect(screen.getByRole('button', { name: 'Show password' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Show repeated password' })).toBeVisible();

    await user.type(screen.getByLabelText('Name'), 'A');
    await user.type(screen.getByLabelText('Email'), 'not-an-email');
    await user.type(password, 'short');
    await user.type(screen.getByLabelText('Repeat password'), 'other');
    // The submit stays disabled until the terms are accepted.
    await user.click(screen.getByRole('checkbox', { name: CONSENT_NAME }));
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByText('Name must be 2 to 15 characters')).toBeVisible();
    expect(screen.getByText('Enter a valid email')).toBeVisible();
    expect(screen.getByText('Password must be at least 15 characters')).toBeVisible();
    expect(screen.getByText('Passwords don’t match')).toBeVisible();
  });

  it('puts the API conflict on the email field in English', async () => {
    server.use(
      http.post('*/api/auth/register', () =>
        HttpResponse.json(
          { statusCode: 409, code: 'auth.email_taken', message: 'Email taken' },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'en' });
    await user.type(screen.getByLabelText('Name'), 'Ada');
    await user.type(screen.getByLabelText('Email'), 'ada@example.com');
    await user.type(screen.getByLabelText(/^Password/), PASSWORD);
    await user.type(screen.getByLabelText('Repeat password'), PASSWORD);
    await user.click(screen.getByRole('checkbox', { name: CONSENT_NAME }));
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByText(/This email is already registered/)).toBeVisible();
  });

  it('shows all eight sections of the terms of use in the dialog', async () => {
    const user = userEvent.setup();
    renderWithApi(<RegisterForm />, { locale: 'en' });

    await user.click(screen.getByRole('button', { name: 'terms of use' }));

    expect(screen.getByRole('dialog')).toHaveAccessibleName('Terms of Use');
    expect(screen.getByText('Version 1.1 · effective January 1, 2027')).toBeVisible();
    expect(
      screen.getByText(/The operator of the Service is the community of contributors/),
    ).toBeVisible();
    expect(screen.getByText(/do not select a governing jurisdiction/)).toBeVisible();
    const repository = screen.getByRole('link', { name: 'project repository' });
    expect(repository).toHaveAttribute('href', PROJECT_REPOSITORY_URL);
    expect(repository).toHaveAttribute('target', '_blank');
    expect(
      screen.getByRole('heading', { name: '1. Purpose and features of the Service' }),
    ).toBeVisible();
    expect(screen.getByRole('heading', { name: '2. Account and security' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '3. Acceptable use' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '4. User content' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '5. Third-party integrations' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '6. Access restrictions' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '7. Changes to these terms' })).toBeVisible();
    expect(
      screen.getByRole('heading', { name: '8. Termination and account deletion' }),
    ).toBeVisible();

    const items = within(screen.getByRole('dialog')).getAllByRole('listitem');
    expect(items).toHaveLength(6);
    expect(items[0]).toHaveTextContent('violate applicable laws');
    expect(items[5]).toHaveTextContent('post another person’s personal data');

    expect(screen.getByText(/Content created collaboratively/)).toBeVisible();
    expect(
      screen.getByText(/through the project repository linked at the beginning of these terms/),
    ).toBeVisible();
    expect(screen.getByText(/Requests in the repository are visible to everyone/)).toBeVisible();
  });
});
