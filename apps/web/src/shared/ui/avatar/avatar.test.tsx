import type { ReactElement } from 'react';
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Avatar, AvatarGroup } from './avatar';
import { renderWithIntl, type RenderWithIntlOptions } from '@/shared/lib/testing';

// These tests assert the Russian texts; English has its own cases.
const renderRu = (ui: ReactElement, options: RenderWithIntlOptions = {}) =>
  renderWithIntl(ui, { locale: 'ru', ...options });

describe('Avatar', () => {
  it('renders initials from the first two words', () => {
    renderRu(<Avatar name="Александр Кузнецов" />);
    expect(screen.getByText('АК')).toBeInTheDocument();
  });

  it('falls back to a neutral user icon without a name', () => {
    renderRu(<Avatar name="  " />);
    expect(screen.queryByText('?')).not.toBeInTheDocument();
    const fallback = document.querySelector('[data-slot="avatar"] > span');
    expect(fallback).toHaveClass('bg-sunken');
  });

  it('keeps the background color deterministic for the same name', () => {
    const { container: first } = renderRu(<Avatar name="Мария Светлова" />);
    const firstClasses = first.querySelector('[data-slot="avatar"] > span')?.className;
    const { container: second } = renderRu(<Avatar name="Мария Светлова" />);
    const secondClasses = second.querySelector('[data-slot="avatar"] > span')?.className;
    expect(firstClasses).toBeTruthy();
    expect(secondClasses).toBe(firstClasses);
  });

  it('renders a presence dot with the palette color', () => {
    renderRu(<Avatar name="Иван Петров" presence="dnd" />);
    const dot = document.querySelector('[data-slot="avatar-presence"]');
    expect(dot).toHaveClass('bg-danger');
    expect(dot).toHaveAttribute('title', 'Не беспокоить');
  });

  it('renders an image when src is given', () => {
    renderRu(<Avatar name="Иван Петров" src="/avatar.png" />);
    expect(screen.getByRole('img', { name: 'Иван Петров' })).toHaveAttribute('src', '/avatar.png');
  });

  it('stays a circle by default and supports the squircle shape', () => {
    renderRu(<Avatar name="Мария Светлова" />);
    expect(document.querySelector('[data-slot="avatar"]')).toHaveAttribute('data-shape', 'circle');
    expect(document.querySelector('[data-slot="avatar"] > span')).toHaveClass('rounded-full');

    renderRu(<Avatar name="Мария Светлова" shape="squircle" />);
    const squircle = document.querySelector('[data-shape="squircle"] > span');
    expect(squircle).toHaveClass('rounded-[9px]');
    expect(squircle).not.toHaveClass('rounded-full');
  });

  it('renders the 36 px members-list size', () => {
    renderRu(<Avatar name="Мария Светлова" size="ml" shape="squircle" />);
    const avatar = document.querySelector('[data-slot="avatar"]');
    expect(avatar).toHaveAttribute('data-size', 'ml');
    expect(avatar?.querySelector('span')).toHaveClass('size-9');
  });
});

describe('AvatarGroup', () => {
  const users = [
    { name: 'Александр Кузнецов' },
    { name: 'Мария Светлова' },
    { name: 'Дмитрий Волков' },
    { name: 'Иван Петров' },
    { name: 'Ольга Смирнова' },
  ];

  it('shows up to max avatars and the rest counter', () => {
    renderRu(<AvatarGroup users={users} max={3} />);
    expect(screen.getByText('+2')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-slot="avatar"]')).toHaveLength(3);
  });

  it('shows all avatars when within the limit', () => {
    renderRu(<AvatarGroup users={users.slice(0, 2)} />);
    expect(screen.queryByText(/^\+\d+$/)).not.toBeInTheDocument();
  });
});
