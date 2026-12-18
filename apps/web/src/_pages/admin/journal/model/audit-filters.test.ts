import { describe, expect, it } from 'vitest';
import { EMPTY_FILTERS, filtersToParams } from './audit-filters';

const draft = (part: Partial<typeof EMPTY_FILTERS>) => ({ ...EMPTY_FILTERS, ...part });

describe('filtersToParams', () => {
  it('maps an empty draft to an empty query', () => {
    expect(filtersToParams(EMPTY_FILTERS)).toEqual({ ok: true, params: {} });
  });

  it('trims values and drops empty strings', () => {
    expect(filtersToParams(draft({ action: '  admin_mode.*  ', actor: '   ' }))).toEqual({
      ok: true,
      params: { action: 'admin_mode.*' },
    });
  });

  it('passes actorKind through', () => {
    expect(filtersToParams(draft({ actorKind: 'CLI' }))).toEqual({
      ok: true,
      params: { actorKind: 'CLI' },
    });
  });

  it.each([
    [{ action: 'Admin Mode' }, 'action'],
    [{ action: 'admin_mode.*.enter' }, 'action'],
    [{ targetType: 'Settings' }, 'target'],
    [{ targetType: 'setting', targetId: 'x'.repeat(300) }, 'target'],
  ])('refuses %j the way the contract does, naming the %s field', (part, error) => {
    expect(filtersToParams(draft(part))).toEqual({ ok: false, error });
  });

  it('rejects a non-uuid actor', () => {
    expect(filtersToParams(draft({ actor: 'not-a-uuid' }))).toEqual({
      ok: false,
      error: 'actor',
    });
    expect(filtersToParams(draft({ actor: '3f5f0f3e-9c4f-4a54-9b47-3f2c8c10b001' }))).toEqual({
      ok: true,
      params: { actor: '3f5f0f3e-9c4f-4a54-9b47-3f2c8c10b001' },
    });
  });

  it('drops a targetId given without a targetType', () => {
    expect(filtersToParams(draft({ targetId: 'files.max_size_mb' }))).toEqual({
      ok: true,
      params: {},
    });
    expect(
      filtersToParams(draft({ targetType: 'setting', targetId: 'files.max_size_mb' })),
    ).toEqual({
      ok: true,
      params: { targetType: 'setting', targetId: 'files.max_size_mb' },
    });
  });

  it('converts datetime-local to ISO', () => {
    const result = filtersToParams(draft({ from: '2026-03-01T10:00', to: '2026-03-02T10:00' }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new Date(result.params.from ?? '').toISOString()).toBe(result.params.from);
      expect(new Date(result.params.to ?? '').toISOString()).toBe(result.params.to);
    }
  });

  it('rejects an inverted period', () => {
    expect(filtersToParams(draft({ from: '2026-03-02T10:00', to: '2026-03-01T10:00' }))).toEqual({
      ok: false,
      error: 'period',
    });
  });
});
