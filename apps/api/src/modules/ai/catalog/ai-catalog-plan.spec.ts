import { describe, expect, it } from 'vitest';
import { catalogBody, catalogItem } from '../../../../test/fixtures/fake-model-catalog.js';
import { isOutdated, planCatalogSync, type StoredModel } from './ai-catalog-plan.js';
import { readCatalog } from './ai-catalog.schema.js';

const NOW = new Date('2026-12-21T12:00:00.000Z');
const EARLIER = new Date('2026-12-20T06:00:00.000Z');
const HOUR_MS = 60 * 60_000;
const hoursAhead = (hours: number) => new Date(NOW.getTime() + hours * HOUR_MS).toISOString();

/** A stored model that is on; its row id is `row:<modelId>`. */
const stored = (modelId: string, fields: Partial<StoredModel> = {}): StoredModel => ({
  id: `row:${modelId}`,
  modelId,
  enabled: true,
  disabledReason: null,
  missingFromCatalogSince: null,
  catalogSyncedAt: EARLIER,
  ...fields,
});

const plan = (rows: StoredModel[], ...items: unknown[]) =>
  planCatalogSync(rows, readCatalog(catalogBody(...items)), NOW);

describe('planCatalogSync', () => {
  it('inserts a new free model switched off, with its parameters', () => {
    expect(plan([], catalogItem('a/one:free')).inserts).toEqual([
      {
        modelId: 'a/one:free',
        displayName: 'Model a/one:free',
        contextLength: 131_072,
        maxCompletionTokens: 8_192,
        isFree: true,
        supportedParameters: ['max_tokens', 'structured_outputs'],
        supportsStructuredOutputs: true,
        expirationDate: null,
        enabled: false,
        disabledReason: null,
        catalogSyncedAt: NOW,
      },
    ]);
  });

  it.each([
    ['no :free suffix', catalogItem('a/one')],
    ['a prompt price', catalogItem('a/one:free', { pricing: { prompt: '0.1', completion: '0' } })],
    [
      'a completion price',
      catalogItem('a/one:free', { pricing: { prompt: '0', completion: '1e-7' } }),
    ],
    [
      'a price too small for a number',
      catalogItem('a/one:free', { pricing: { prompt: '1e-999', completion: '0' } }),
    ],
    [
      'a price that is not fixed',
      catalogItem('a/one:free', { pricing: { prompt: '-1', completion: '-1' } }),
    ],
  ])('treats a model with %s as paid: never inserted, switched off when stored', (_, item) => {
    expect(plan([], item).inserts).toEqual([]);

    const { updates, switchOffs } = plan([stored(item.id)], item);
    expect(updates[0]?.changes).toMatchObject({
      isFree: false,
      enabled: false,
      disabledReason: 'paid',
    });
    expect(switchOffs).toEqual([
      { id: `row:${item.id}`, modelId: item.id, previousReason: null, reason: 'paid' },
    ]);
  });

  it.each(['0', '0.000', '0e-999'])('takes the price %s for free', (price) => {
    const item = catalogItem('a/one:free', { pricing: { prompt: price, completion: price } });
    expect(plan([], item).inserts).toHaveLength(1);
  });

  it('knows a catalog requested before the last applied one', () => {
    const rows = [stored('a/one:free'), stored('a/two:free', { catalogSyncedAt: NOW })];
    expect(isOutdated(rows, EARLIER)).toBe(true);
    expect(isOutdated(rows, NOW)).toBe(false);
    expect(isOutdated([], EARLIER)).toBe(false);
  });

  it('refreshes a model that is on and leaves the switch alone', () => {
    const { updates, switchOffs } = plan(
      [stored('a/one:free')],
      catalogItem('a/one:free', { supported_parameters: ['tools'] }),
    );
    expect(updates[0]?.changes).toMatchObject({
      supportedParameters: ['tools'],
      supportsStructuredOutputs: false,
      catalogSyncedAt: NOW,
    });
    expect(updates[0]?.changes).not.toHaveProperty('enabled');
    expect(switchOffs).toEqual([]);
  });

  it.each([
    [hoursAhead(23), true],
    [hoursAhead(24), true],
    [hoursAhead(25), false],
    [hoursAhead(-1), true],
    // A bare date is its midnight in UTC: 12 and 36 hours ahead.
    ['2026-12-22', true],
    ['2026-12-23', false],
  ])('with the expiration date %s, switches off: %s', (date, off) => {
    const { updates, switchOffs } = plan(
      [stored('a/one:free')],
      catalogItem('a/one:free', { expiration_date: date }),
    );
    expect(updates[0]?.changes.expirationDate).toEqual(new Date(date));
    expect(updates[0]?.changes.enabled).toBe(off ? false : undefined);
    expect(switchOffs.map(({ reason }) => reason)).toEqual(off ? ['expiring'] : []);
  });

  it('switches off and marks a model that left the catalog', () => {
    const { missing, switchOffs } = plan([stored('a/gone:free')], catalogItem('a/one:free'));
    expect(missing).toEqual([
      {
        id: 'row:a/gone:free',
        changes: { enabled: false, disabledReason: 'missing', missingFromCatalogSince: NOW },
      },
    ]);
    expect(switchOffs).toHaveLength(1);
  });

  it('marks a missing model that was already off without a switch-off to audit', () => {
    const { missing, switchOffs } = plan(
      [stored('a/gone:free', { enabled: false })],
      catalogItem('a/one:free'),
    );
    expect(missing).toHaveLength(1);
    expect(switchOffs).toEqual([]);
  });

  it('leaves a model that is still missing alone, and keeps its first date when it was on', () => {
    const marked = { missingFromCatalogSince: EARLIER, disabledReason: 'missing' };
    const again = plan(
      [stored('a/gone:free', { ...marked, enabled: false })],
      catalogItem('a/one:free'),
    );
    expect([again.missing, again.switchOffs]).toEqual([[], []]);

    const switchedOn = plan([stored('a/gone:free', marked)], catalogItem('a/one:free'));
    expect(switchedOn.missing[0]?.changes.missingFromCatalogSince).toEqual(EARLIER);
    expect(switchedOn.switchOffs).toHaveLength(1);
  });

  it('clears the mark of a model that came back and does not switch it on', () => {
    const { updates } = plan(
      [
        stored('a/one:free', {
          enabled: false,
          disabledReason: 'missing',
          missingFromCatalogSince: EARLIER,
        }),
      ],
      catalogItem('a/one:free'),
    );
    expect(updates[0]?.changes.missingFromCatalogSince).toBeNull();
    expect(updates[0]?.changes).not.toHaveProperty('enabled');
  });

  it('does not call a model missing when only its item is unreadable', () => {
    const result = plan(
      [stored('a/bad:free')],
      catalogItem('a/bad:free', { context_length: 'many' }),
      catalogItem('a/one:free'),
    );
    expect([result.updates, result.missing, result.switchOffs]).toEqual([[], [], []]);
    expect(result.inserts).toHaveLength(1);
  });

  it('switches nobody off as missing while some item has no readable id', () => {
    const result = plan([stored('a/gone:free')], { name: 'nameless' }, catalogItem('a/one:free'));
    expect(result).toMatchObject({ missing: [], switchOffs: [], heldMissing: 1 });
  });

  it('takes a mass disappearance for half a list, but still applies what the list says', () => {
    const rows = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => stored(`x/${name}:free`));
    const present = (...names: string[]) => names.map((name) => catalogItem(`x/${name}:free`));

    const half = plan(rows, ...present('a', 'b', 'c'), catalogItem('x/new:free'));
    expect(half).toMatchObject({ missing: [], switchOffs: [], heldMissing: 3 });
    expect([half.updates.length, half.inserts.length]).toEqual([3, 1]);

    const fewer = plan(rows, ...present('a', 'b', 'c', 'd'));
    expect(fewer.heldMissing).toBe(0);
    expect(fewer.switchOffs.map(({ reason }) => reason)).toEqual(['missing', 'missing']);
  });
});
