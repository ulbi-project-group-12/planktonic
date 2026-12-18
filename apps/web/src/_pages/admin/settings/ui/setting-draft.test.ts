import { describe, expect, it } from 'vitest';
import type { AdminSettings200SettingsItem as SystemSetting } from '@/shared/api';
import { draftChanged, draftFor, draftToValue, kindFor } from './setting-draft';

const base = {
  key: 'x',
  category: 'A',
  categoryName: 'Registration',
  description: '',
  storage: 'DB',
  lockedByEnv: false,
  readOnly: false,
  secret: false,
  isSet: false,
  env: null,
  requiresReason: false,
  version: 0,
} as unknown as SystemSetting;

const withValue = (value: unknown, extra: Partial<SystemSetting> = {}): SystemSetting => ({
  ...base,
  value,
  defaultValue: value,
  ...extra,
});

describe('kindFor', () => {
  it.each([
    [withValue(true), 'boolean'],
    [withValue('open', { key: 'access.registration_mode' }), 'enum'],
    [withValue(24), 'number'],
    [withValue('hello'), 'string'],
    [withValue('a@b.c', { key: 'mail.reply_to' }), 'nullable-string'],
    [withValue(['a', 'b']), 'string-list'],
    [withValue([1, 2]), 'json'],
    [withValue({ a: true, b: false }), 'bool-map'],
    [withValue({ nested: { a: 1 } }), 'json'],
    [withValue({}), 'json'],
  ])('maps %j to %s', (setting, expected) => {
    expect(kindFor(setting)).toBe(expected);
  });

  it('maps a null value of a known numeric key to nullable-number', () => {
    expect(kindFor(withValue(null, { key: 'access.user_cap' }))).toBe('nullable-number');
  });

  it('maps a null value with a numeric default to nullable-number', () => {
    const setting = withValue(null, { defaultValue: 5 });
    expect(kindFor(setting)).toBe('nullable-number');
  });

  it('keeps the unset toggle on a nullable number that holds a value', () => {
    expect(kindFor(withValue(500, { key: 'access.user_cap' }))).toBe('nullable-number');
    expect(draftFor(withValue(500, { key: 'access.user_cap' }))).toEqual({
      kind: 'nullable-number',
      unset: false,
      text: '500',
    });
  });

  it.each(['mail.support_address', 'links.terms', 'links.help', 'observability.glitchtip_url'])(
    'keeps the unset toggle on the nullable string %s that holds a value',
    (key) => {
      expect(kindFor(withValue('https://example.com/x', { key }))).toBe('nullable-string');
    },
  );

  it('edits features.flags as JSON: its flag names are open, not fixed fields', () => {
    expect(kindFor(withValue({ beta: true }, { key: 'features.flags' }))).toBe('json');
  });

  it('maps an unknown null key to nullable-string', () => {
    expect(kindFor(withValue(null))).toBe('nullable-string');
  });
});

describe('draftFor + draftToValue', () => {
  it('round-trips scalars', () => {
    expect(draftToValue(draftFor(withValue(true)))).toEqual({ ok: true, value: true });
    expect(draftToValue(draftFor(withValue(7)))).toEqual({ ok: true, value: 7 });
    expect(draftToValue(draftFor(withValue('x')))).toEqual({ ok: true, value: 'x' });
  });

  it('rejects a non-integer number draft', () => {
    expect(draftToValue({ kind: 'number', text: 'abc' })).toEqual({
      ok: false,
      error: 'number',
    });
    expect(draftToValue({ kind: 'number', text: '1.5' })).toEqual({
      ok: false,
      error: 'number',
    });
    expect(draftToValue({ kind: 'number', text: '' })).toEqual({ ok: false, error: 'number' });
  });

  it('parses an integer text', () => {
    expect(draftToValue({ kind: 'number', text: ' 42 ' })).toEqual({ ok: true, value: 42 });
  });

  it('returns null for an unset nullable draft', () => {
    expect(draftToValue({ kind: 'nullable-number', unset: true, text: '' })).toEqual({
      ok: true,
      value: null,
    });
    expect(draftToValue({ kind: 'nullable-string', unset: true, text: '' })).toEqual({
      ok: true,
      value: null,
    });
  });

  it('splits a string list by lines, trimming and dropping empties', () => {
    expect(draftToValue({ kind: 'string-list', text: ' a.com \n\nb.com\n' })).toEqual({
      ok: true,
      value: ['a.com', 'b.com'],
    });
  });

  it('rejects invalid JSON', () => {
    expect(draftToValue({ kind: 'json', text: '{nope' })).toEqual({ ok: false, error: 'json' });
  });

  it('parses JSON objects', () => {
    expect(draftToValue({ kind: 'json', text: '{"a": 1}' })).toEqual({
      ok: true,
      value: { a: 1 },
    });
  });
});

describe('draftChanged', () => {
  it('is false for a fresh draft', () => {
    const setting = withValue({ a: true });
    expect(draftChanged(draftFor(setting), setting)).toBe(false);
  });

  it('is true after an edit', () => {
    const setting = withValue(10);
    expect(draftChanged({ kind: 'number', text: '11' }, setting)).toBe(true);
  });

  it('is true when the draft cannot be parsed (Save stays clickable to show the error)', () => {
    const setting = withValue({});
    expect(draftChanged({ kind: 'json', text: '{' }, setting)).toBe(true);
  });
});
