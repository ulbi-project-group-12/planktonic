import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { PullRequestSummary } from '@app/contracts';
import { renderWithIntl } from '@/shared/lib/testing';
import { PullRequestCard } from './pull-request-card';

const pullRequest: PullRequestSummary = {
  number: 12,
  title: 'Add the launch checklist',
  url: 'https://github.com/acme/web/pull/12',
  authorLogin: 'octocat',
  state: 'OPEN',
  ciState: null,
  reviewState: null,
  reviewRequested: 0,
};

const card = (changes: Partial<PullRequestSummary> = {}) => (
  <PullRequestCard pullRequest={{ ...pullRequest, ...changes }} />
);

describe('PullRequestCard', () => {
  it.each([
    [{ state: 'OPEN' }, 'Open'],
    [{ state: 'DRAFT' }, 'Draft'],
    [{ state: 'MERGED' }, 'Merged'],
    [{ state: 'CLOSED' }, 'Closed'],
    [{ ciState: 'SUCCESS' }, 'Checks passed'],
    [{ ciState: 'FAILURE' }, 'Checks failed'],
    [{ ciState: 'NEUTRAL' }, 'Checks: no result'],
    [{ reviewState: 'APPROVED' }, 'Approved'],
    [{ reviewState: 'CHANGES_REQUESTED' }, 'Changes requested'],
    [{ reviewRequested: 2 }, 'Review requested: 2'],
  ] as const)('shows %o as a word with an icon', (changes, word) => {
    renderWithIntl(card(changes));

    expect(screen.getByText(word).previousElementSibling?.tagName).toBe('svg');
  });

  it('shows no checks and no review when there is nothing to say', () => {
    renderWithIntl(card());

    expect(screen.queryByText(/checks|review|approved|changes/i)).not.toBeInTheDocument();
  });

  it('shows the verdict rather than the people still asked', () => {
    renderWithIntl(card({ reviewState: 'APPROVED', reviewRequested: 1 }));

    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.queryByText(/Review requested/)).not.toBeInTheDocument();
  });

  it('links the title to GitHub in a new tab', () => {
    renderWithIntl(card());

    const link = screen.getByRole('link', { name: pullRequest.title });
    expect(link).toHaveAttribute('href', pullRequest.url);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each([
    'https://github.com.evil.example/acme/web/pull/12',
    'http://github.com/acme/web/pull/12',
    'javascript:alert(1)',
  ])('does not link %s', (url) => {
    renderWithIntl(card({ url }));

    expect(screen.getByText(pullRequest.title)).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows the login, or says the author is unknown', () => {
    const { unmount } = renderWithIntl(card());
    expect(screen.getByText('by octocat')).toBeInTheDocument();
    unmount();

    renderWithIntl(card({ authorLogin: null }));
    expect(screen.getByText('Author unknown')).toBeInTheDocument();
  });

  it('names itself for a screen reader without repeating its text', () => {
    renderWithIntl(card({ number: 1234 }));

    expect(screen.getByRole('group', { name: 'Pull request #1234' })).toBeInTheDocument();
  });

  it.each(['MERGED', 'CLOSED'] as const)('asks no review of a %s one', (state) => {
    renderWithIntl(card({ state, reviewRequested: 2 }));

    expect(screen.queryByText(/Review requested/)).not.toBeInTheDocument();
  });

  it('asks for a review of a draft', () => {
    renderWithIntl(card({ state: 'DRAFT', reviewRequested: 2 }));

    expect(screen.getByText('Review requested: 2')).toBeInTheDocument();
  });

  it('leaves out the statuses of values it does not know', () => {
    // next-intl reports a key it has no text for here.
    const errors = vi.spyOn(console, 'error');
    renderWithIntl(
      card({ state: 'QUEUED', ciState: 'SKIPPED', reviewState: 'DISMISSED' } as never),
    );

    const group = screen.getByRole('group', { name: 'Pull request #12' });
    expect(group).not.toHaveTextContent(/QUEUED|SKIPPED|DISMISSED|pullRequest\./);
    // The mark of the header is the only icon left.
    expect(group.querySelectorAll('svg')).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  // jsdom measures nothing: the classes that hold the height are checked instead.
  it('keeps the title two lines high and a slot for every status', () => {
    renderWithIntl(card());

    expect(screen.getByRole('link').parentElement).toHaveClass('min-h-[2lh]');
    const slots = screen.getByText('Open').parentElement?.parentElement?.children;
    expect(slots).toHaveLength(3);
    for (const slot of slots ?? []) expect(slot).toHaveClass('h-6');
  });
});
