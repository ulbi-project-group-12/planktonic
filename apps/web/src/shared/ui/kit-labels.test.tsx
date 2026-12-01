import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/shared/i18n';
import { renderWithIntl } from '@/shared/lib/testing';
import { Alert } from './alert';
import { Avatar } from './avatar';
import { Button } from './button';
import { Chip } from './chip';
import { Modal } from './modal';
import { LoadMore, Pagination, PaginationStatus } from './pagination';
import { Select } from './select';
import { Spinner } from './spinner';
import { Table } from './table';
import { Toast, ToastProvider } from './toast';

/**
 * The UI kit's own labels (UL-456) come from the `ui` catalog: one table per language, so a
 * label that stays hard-coded, or a key that falls back to its name, fails here.
 */
const LABELS = {
  en: {
    loading: 'Loading…',
    spinner: 'Loading',
    close: 'Close',
    dialog: 'Dialog',
    remove: 'Remove',
    away: 'Away',
    placeholder: 'Select…',
    search: 'Search the list',
    nothing: 'Nothing found',
    selected: 'Selected: 1 of 2',
    shown: 'Showing 2 of 2 · scroll for more',
    selectAll: 'Select all',
    selectRow: 'Select row',
    actions: 'Actions',
    noData: 'No data',
    pagination: 'Pagination',
    previous: 'Previous',
    next: 'Next',
    page: 'Page 2',
    loadMore: 'Load more',
    batch: 'loads 21 more messages',
    batchOne: 'loads 1 more message',
    status: 'Showing 20 of 134',
    notifications: 'Notifications',
  },
  ru: {
    loading: 'Загрузка…',
    spinner: 'Загрузка',
    close: 'Закрыть',
    dialog: 'Диалог',
    remove: 'Убрать',
    away: 'Отошёл',
    placeholder: 'Выберите…',
    search: 'Поиск по списку',
    nothing: 'Ничего не найдено',
    selected: 'Выбрано: 1 из 2',
    shown: 'Показано 2 из 2 · скролл продолжает',
    selectAll: 'Выбрать все',
    selectRow: 'Выбрать строку',
    actions: 'Действия',
    noData: 'Нет данных',
    pagination: 'Пагинация',
    previous: 'Назад',
    next: 'Вперёд',
    page: 'Страница 2',
    loadMore: 'Загрузить ещё',
    batch: 'подгрузит 21 сообщение',
    batchOne: 'подгрузит 1 сообщение',
    status: 'Показано 20 из 134',
    notifications: 'Уведомления',
  },
} satisfies Record<Locale, Record<string, string>>;

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
];

describe.each(['en', 'ru'] as const)('UI kit labels in %s', (locale) => {
  const label = LABELS[locale];
  const render = (ui: Parameters<typeof renderWithIntl>[0]) => renderWithIntl(ui, { locale });

  it('button, spinner, chip, avatar, alert', () => {
    render(
      <>
        <Button loading />
        <Spinner />
        <Chip onRemove={vi.fn()}>tag</Chip>
        <Avatar name="Ada Lovelace" presence="away" />
        <Alert title="Saved" closable onClose={vi.fn()} />
      </>,
    );
    expect(screen.getByRole('button', { name: label.loading })).toBeInTheDocument();
    expect(screen.getByLabelText(label.spinner)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: label.remove })).toBeInTheDocument();
    expect(screen.getByTitle(label.away)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: label.close })).toBeInTheDocument();
  });

  it('modal without a title', () => {
    render(
      <Modal isShown onClose={vi.fn()}>
        body
      </Modal>,
    );
    const dialog = screen.getByRole('dialog', { name: label.dialog });
    expect(within(dialog).getByRole('button', { name: label.close })).toBeInTheDocument();
  });

  it('select: placeholder, search, counters, empty result', async () => {
    const user = userEvent.setup();
    render(
      <Select
        aria-label="letters"
        options={options}
        value={['a']}
        onValueChange={vi.fn()}
        multiple
        searchable
      />,
    );
    await user.click(screen.getByRole('button', { name: 'letters' }));
    expect(screen.getByText(label.selected)).toBeInTheDocument();
    expect(screen.getByText(label.shown)).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: label.search }), 'zzz');
    expect(screen.getByText(label.nothing)).toBeInTheDocument();
  });

  it('select placeholder', () => {
    render(<Select aria-label="letters" options={options} value={[]} onValueChange={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'letters' })).toHaveTextContent(label.placeholder);
  });

  it('table: selection, actions, empty state', () => {
    const columns = [{ id: 'name', header: 'Name', accessor: (row: { id: string }) => row.id }];
    const { rerender } = render(
      <Table
        data={[{ id: 'one' }]}
        columns={columns}
        rowKey={(row) => row.id}
        caption="rows"
        selectable
        actions={[{ label: 'Edit', onSelect: vi.fn() }]}
      />,
    );
    expect(screen.getByRole('checkbox', { name: label.selectAll })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: label.selectRow })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: label.actions })).toBeInTheDocument();

    rerender(<Table data={[]} columns={columns} rowKey={(row) => row.id} caption="rows" />);
    expect(screen.getByText(label.noData)).toBeInTheDocument();
  });

  it('pagination, load more and the status line', () => {
    render(
      <>
        <Pagination page={1} totalPages={3} onPageChange={vi.fn()} />
        <Pagination
          page={1}
          totalPages={3}
          onPageChange={vi.fn()}
          variant="compact"
          aria-label="compact"
        />
        <LoadMore onLoadMore={vi.fn()} batchSize={21} />
        <LoadMore onLoadMore={vi.fn()} batchSize={1} />
        <PaginationStatus shown={20} total={134} />
      </>,
    );
    const numbers = screen.getByRole('navigation', { name: label.pagination });
    expect(within(numbers).getByRole('button', { name: label.previous })).toBeInTheDocument();
    expect(within(numbers).getByRole('button', { name: label.next })).toBeInTheDocument();
    expect(within(numbers).getByRole('button', { name: label.page })).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'compact' })).getByText(label.previous),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: label.loadMore })).toHaveLength(2);
    expect(screen.getByText(label.batch)).toBeInTheDocument();
    expect(screen.getByText(label.batchOne)).toBeInTheDocument();
    expect(screen.getByText(label.status)).toBeInTheDocument();
  });

  it('toast: the close button and the notifications region', () => {
    render(
      <ToastProvider>
        <Toast open title="Saved" />
      </ToastProvider>,
    );
    expect(
      screen.getByRole('region', { name: new RegExp(label.notifications) }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: label.close })).toBeInTheDocument();
  });
});
