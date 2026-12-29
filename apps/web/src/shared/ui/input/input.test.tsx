import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { describe, expect, it } from 'vitest';
import { Input } from './input';

describe('Input', () => {
  it('renders with placeholder', () => {
    render(<Input placeholder="Введите название" aria-label="Поле" />);
    expect(screen.getByLabelText('Поле')).toHaveAttribute('placeholder', 'Введите название');
  });

  it('links the label to the input', () => {
    render(<Input label="Название пространства" />);
    expect(screen.getByLabelText('Название пространства')).toBeInTheDocument();
  });

  it('renders a prefix before the value', () => {
    render(<Input prefix="example.app/" defaultValue="hq" aria-label="Адрес" />);
    expect(screen.getByText('example.app/')).toBeInTheDocument();
    expect(screen.getByLabelText('Адрес')).toHaveValue('hq');
  });

  // jsdom has no layout: the classes are checked here, the look in Storybook.
  it('gives the prefix the class that takes back the row gap beside the field', () => {
    render(<Input prefix="example.app/" icon={<svg />} aria-label="Address" />);
    // The negative margin takes back the gap of the row, on the side of the field only.
    expect(screen.getByText('example.app/')).toHaveClass('-mr-2');
    expect(screen.getByLabelText('Address').parentElement).toHaveClass('gap-2');
  });

  it('focuses the field on a prefix click and still hands the element to the caller ref', async () => {
    // react-hook-form's register() passes a ref: it must not switch the click-to-focus off.
    const ref = createRef<HTMLInputElement>();
    render(<Input ref={ref} prefix="example.app/" aria-label="Адрес" />);

    await userEvent.click(screen.getByText('example.app/'));

    expect(screen.getByLabelText('Адрес')).toHaveFocus();
    expect(ref.current).toBe(screen.getByLabelText('Адрес'));
  });

  it('keeps the focus on an action control when it is clicked', async () => {
    render(<Input aria-label="Пароль" action={<button type="button">Показать</button>} />);

    await userEvent.click(screen.getByRole('button', { name: 'Показать' }));

    expect(screen.getByRole('button', { name: 'Показать' })).toHaveFocus();
    expect(screen.getByLabelText('Пароль')).not.toHaveFocus();
  });

  it('shows an error message and error status', () => {
    render(<Input label="Slug" defaultValue="hq" status="error" message="Slug уже занят" />);
    expect(screen.getByText('Slug уже занят')).toBeInTheDocument();
    expect(document.querySelector('[data-status="error"]')).toBeInTheDocument();
  });

  it('shows a success message and success status', () => {
    render(<Input label="Slug" defaultValue="hq-team" status="success" message="Адрес свободен" />);
    expect(screen.getByText('Адрес свободен')).toBeInTheDocument();
    expect(document.querySelector('[data-status="success"]')).toBeInTheDocument();
  });

  it('supports success state without a message', () => {
    render(<Input defaultValue="alerts" status="success" aria-label="Поиск" />);
    expect(document.querySelector('[data-status="success"]')).toBeInTheDocument();
    expect(screen.queryByText('Адрес свободен')).not.toBeInTheDocument();
  });

  it('renders hint only when no message is given', () => {
    render(<Input hint="От 3 до 50 символов" aria-label="Поле" />);
    expect(screen.getByText('От 3 до 50 символов')).toBeInTheDocument();
  });

  it('prefers message over hint', () => {
    render(<Input hint="Подсказка" message="Сообщение" aria-label="Поле" />);
    expect(screen.getByText('Сообщение')).toBeInTheDocument();
    expect(screen.queryByText('Подсказка')).not.toBeInTheDocument();
  });

  it('marks the error state and describes the field with its message', () => {
    render(<Input label="Slug" status="error" message="Slug уже занят" />);
    const input = screen.getByLabelText('Slug');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('Slug уже занят');
  });

  it('keeps an external description next to the error message', () => {
    render(
      <>
        <p id="slug-help">Латиница и цифры</p>
        <Input label="Slug" status="error" message="Slug уже занят" aria-describedby="slug-help" />
      </>,
    );
    expect(screen.getByLabelText('Slug')).toHaveAccessibleDescription(
      'Латиница и цифры Slug уже занят',
    );
  });

  it('describes the field with its hint and is not invalid by default', () => {
    render(<Input label="Название" hint="От 3 до 50 символов" />);
    const input = screen.getByLabelText('Название');
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).toHaveAccessibleDescription('От 3 до 50 символов');
  });

  it('disables the input', () => {
    render(<Input disabled aria-label="Поле" />);
    expect(screen.getByLabelText('Поле')).toBeDisabled();
  });
});
