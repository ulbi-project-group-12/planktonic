import { describe, expect, it, vi } from 'vitest';
import {
  createSerializers,
  generateRequestId,
  stripSensitiveQueryParams,
} from './request-logging.js';

describe('stripSensitiveQueryParams', () => {
  it('keeps a paramless URL untouched', () => {
    expect(stripSensitiveQueryParams('/api/health')).toBe('/api/health');
  });

  it('removes token and X-Amz params, keeping the rest in order', () => {
    expect(
      stripSensitiveQueryParams(
        '/api/files/1?afterSeq=10&token=invite-secret&X-Amz-Signature=abc&X-Amz-Expires=300&limit=20',
      ),
    ).toBe('/api/files/1?afterSeq=10&limit=20');
  });

  it('drops the question mark when every param is sensitive', () => {
    expect(stripSensitiveQueryParams('/api/invites?token=secret')).toBe('/api/invites');
  });

  it('matches param keys case-insensitively and percent-encoded', () => {
    expect(stripSensitiveQueryParams('/x?TOKEN=a&x-amz-algorithm=b&%74oken=c&keep=1')).toBe(
      '/x?keep=1',
    );
  });

  it('keeps a param merely containing the word token', () => {
    expect(stripSensitiveQueryParams('/x?csrf_token_marker=1')).toBe('/x?csrf_token_marker=1');
  });
});

describe('generateRequestId', () => {
  function responseMock() {
    return { setHeader: vi.fn() };
  }

  it('echoes a well-formed incoming id back and sets the response header', () => {
    const response = responseMock();
    const id = generateRequestId({ headers: { 'x-request-id': 'abc12345-xyz' } }, response);
    expect(id).toBe('abc12345-xyz');
    expect(response.setHeader).toHaveBeenCalledWith('x-request-id', 'abc12345-xyz');
  });

  it.each([
    ['too short', 'abc'],
    ['whitespace inside', 'abc 12345678'],
    ['newline injection', 'abc12345\ninjected'],
    ['overlong', 'a'.repeat(129)],
    ['an array value', undefined],
  ])('generates a fresh uuid when the incoming id is %s', (_label, incoming) => {
    const response = responseMock();
    const id = generateRequestId({ headers: { 'x-request-id': incoming } }, response);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(response.setHeader).toHaveBeenCalledWith('x-request-id', id);
  });

  it('generates a uuid without any incoming header', () => {
    const response = responseMock();
    const id = generateRequestId({}, response);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('createSerializers', () => {
  const serializers = createSerializers('api-1');

  it('keeps requestId, method, stripped url and instanceId, no headers or body', () => {
    const serialized = serializers.req({
      id: 'req-12345678',
      method: 'GET',
      url: '/api/files?token=secret&page=2',
      // fields a default serializer would leak; they must not survive
      headers: { cookie: 'refresh=secret', authorization: 'Bearer secret' },
      body: { password: 'secret' },
    } as never);
    expect(serialized).toEqual({
      requestId: 'req-12345678',
      method: 'GET',
      url: '/api/files?page=2',
      instanceId: 'api-1',
    });
  });

  it('adds userId only when the guard authenticated the request', () => {
    expect(
      serializers.req({ id: 'r-12345678', method: 'GET', url: '/', user: { id: 'user-1' } }),
    ).toMatchObject({ userId: 'user-1' });
    expect(serializers.req({ id: 'r-12345678', method: 'GET', url: '/' })).not.toHaveProperty(
      'userId',
    );
  });

  it('keeps only the status code of the response, never set-cookie headers', () => {
    expect(serializers.res({ statusCode: 200 })).toEqual({ statusCode: 200 });
  });
});
