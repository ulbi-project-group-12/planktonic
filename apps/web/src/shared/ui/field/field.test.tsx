import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Checkbox } from '@/shared/ui/checkbox';
import { Input } from '@/shared/ui/input';
import { Select } from '@/shared/ui/select';
import { Textarea } from '@/shared/ui/textarea';
import { Field } from './field';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('Field', () => {
  it('finds the control by its label', () => {
    renderRu(
      <Field label="Email">
        <Input />
      </Field>,
    );
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeInTheDocument();
  });

  it('generates an id for the control and points the label at it', () => {
    renderRu(
      <Field label="Email">
        <Input />
      </Field>,
    );
    const input = screen.getByRole('textbox', { name: 'Email' });
    expect(input.id).not.toBe('');
    expect(screen.getByText('Email')).toHaveAttribute('for', input.id);
  });

  it('links the hint via aria-describedby', () => {
    renderRu(
      <Field label="Email" hint="Мы не передаём адрес третьим лицам">
        <Input />
      </Field>,
    );
    expect(screen.getByRole('textbox', { name: 'Email' })).toHaveAccessibleDescription(
      'Мы не передаём адрес третьим лицам',
    );
  });

  it('links the error, sets aria-invalid and keeps the hint description', () => {
    renderRu(
      <Field label="Email" hint="Формат user@example.com" error="Этот адрес уже занят">
        <Input status="error" />
      </Field>,
    );
    const input = screen.getByRole('textbox', { name: 'Email' });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('Формат user@example.com Этот адрес уже занят');
  });

  it('keeps an external aria-describedby of the control together with the error', () => {
    renderRu(
      <>
        <Field label="Email" error="Этот адрес уже занят">
          <Input aria-describedby="external-help" />
        </Field>
        <p id="external-help">Внешнее описание</p>
      </>,
    );
    expect(screen.getByRole('textbox', { name: 'Email' })).toHaveAccessibleDescription(
      'Внешнее описание Этот адрес уже занят',
    );
  });

  it('respects the control id given explicitly', () => {
    renderRu(
      <Field label="Email">
        <Input id="signup-email" />
      </Field>,
    );
    expect(screen.getByRole('textbox', { name: 'Email' })).toHaveAttribute('id', 'signup-email');
  });

  it('marks the label required', () => {
    renderRu(
      <Field label="Пароль" required>
        <Input type="password" />
      </Field>,
    );
    expect(screen.getByText('*')).toBeInTheDocument();
  });

  it('labels a checkbox and toggles it by clicking the label', async () => {
    const user = userEvent.setup();
    renderRu(
      <Field label="Принимаю условия">
        <Checkbox onCheckedChange={() => {}} />
      </Field>,
    );
    await user.click(screen.getByText('Принимаю условия'));
    expect(screen.getByRole('checkbox')).toHaveAttribute('data-state', 'checked');
  });

  it('passes aria props down to a native select control', () => {
    renderRu(
      <Field label="Направление" error="Выберите направление">
        <select>
          <option>Разработка</option>
        </select>
      </Field>,
    );
    const select = screen.getByRole('combobox', { name: 'Направление' });
    expect(select).toHaveAttribute('aria-invalid', 'true');
    expect(select).toHaveAccessibleDescription('Выберите направление');
  });

  it('wires aria-invalid and aria-describedby into the Select trigger', () => {
    const options = [
      { value: 'dev', label: 'Разработка' },
      { value: 'design', label: 'Дизайн' },
    ];
    renderRu(
      <Field label="Направление" hint="Покажем подходящие шаблоны" error="Выберите направление">
        <Select options={options} value={[]} onValueChange={() => {}} />
      </Field>,
    );
    const trigger = screen.getByRole('button', { name: 'Направление' });
    expect(trigger).toHaveAttribute('aria-invalid', 'true');
    expect(trigger).toHaveAccessibleDescription('Покажем подходящие шаблоны Выберите направление');
  });

  it('treats empty error and hint as absent', () => {
    renderRu(
      <Field label="Email" hint="" error="">
        <Input />
      </Field>,
    );
    const input = screen.getByRole('textbox', { name: 'Email' });
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).not.toHaveAttribute('aria-describedby');
  });

  it('shows the error look on the control without a separate status', () => {
    renderRu(
      <Field label="Email" error="Этот адрес уже занят">
        <Input />
      </Field>,
    );
    const input = screen.getByRole('textbox', { name: 'Email' });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.closest('[data-slot="input"]')).toHaveAttribute('data-status', 'error');
  });

  it('marks the control required for assistive tech', () => {
    renderRu(
      <Field label="Пароль" required>
        <Input type="password" />
      </Field>,
    );
    expect(screen.getByLabelText(/Пароль/)).toHaveAttribute('aria-required', 'true');
  });

  it('disables the control', () => {
    renderRu(
      <Field label="Описание" disabled>
        <Textarea />
      </Field>,
    );
    expect(screen.getByRole('textbox', { name: 'Описание' })).toBeDisabled();
  });

  it('keeps the field label as the name of a multiple Select and describes the selection', () => {
    const options = [
      { value: 'dev', label: 'Разработка' },
      { value: 'design', label: 'Дизайн' },
    ];
    renderRu(
      <Field label="Направление" hint="Можно несколько">
        <Select multiple options={options} value={['dev', 'design']} onValueChange={() => {}} />
      </Field>,
    );
    const trigger = screen.getByRole('button', { name: 'Направление' });
    expect(trigger).toHaveAccessibleDescription('Разработка, Дизайн Можно несколько');
  });
});
