import { describe, expect, it } from 'vitest';
import { hasSearchFilters, readSearchFilters, toApiFilters } from './search-filters';

const ID = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

describe('readSearchFilters', () => {
  it('reads every filter of the URL', () => {
    const params = new URLSearchParams({
      q: 'x',
      project: 'WEB',
      channel: ID,
      author: ID,
      from: '2026-03-01',
      to: '2026-03-05',
    });
    expect(readSearchFilters(params)).toEqual({
      project: 'WEB',
      channel: ID,
      author: ID,
      from: '2026-03-01',
      to: '2026-03-05',
    });
  });

  it('ignores malformed values', () => {
    const params = new URLSearchParams({
      project: 'web!',
      channel: 'general',
      author: '1',
      from: '2026-02-30',
      to: '05.03.2026',
    });
    expect(readSearchFilters(params)).toEqual({});
    expect(hasSearchFilters(readSearchFilters(params))).toBe(false);
  });
});

describe('toApiFilters', () => {
  it('turns the days into a half-open interval of local day starts', () => {
    const api = toApiFilters({ from: '2026-03-01', to: '2026-03-05' }, undefined);
    expect(api.from).toBe(new Date(2026, 2, 1).toISOString());
    expect(api.to).toBe(new Date(2026, 2, 6).toISOString());
  });

  it('swaps a range typed backwards', () => {
    expect(toApiFilters({ from: '2026-03-05', to: '2026-03-01' }, undefined)).toEqual({
      from: new Date(2026, 2, 1).toISOString(),
      to: new Date(2026, 2, 6).toISOString(),
    });
  });

  it('crosses a month end', () => {
    expect(toApiFilters({ to: '2026-02-28' }, undefined).to).toBe(
      new Date(2026, 2, 1).toISOString(),
    );
  });

  it('passes the project id, the channel and the author', () => {
    expect(toApiFilters({ project: 'WEB', channel: ID, author: ID }, 'p-id')).toEqual({
      projectId: 'p-id',
      channelIds: ID,
      authorId: ID,
    });
  });
});
