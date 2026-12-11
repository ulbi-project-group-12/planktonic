import { describe, expect, it } from 'vitest';
import { columnLabel } from './column-label';

const translate = (key: string) => `t:${key}`;

describe('columnLabel', () => {
  it('translates a seeded base column and keeps a custom name as is', () => {
    const id = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
    expect(columnLabel({ id, name: 'In progress', category: 'IN_PROGRESS' }, translate)).toBe(
      't:inProgress',
    );
    expect(columnLabel({ id, name: 'QA', category: 'REVIEW' }, translate)).toBe('QA');
  });
});
