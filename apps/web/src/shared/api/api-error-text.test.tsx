import { ERROR_CODES } from '@app/contracts';
import { onlineManager } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import type { Locale } from '../i18n';
import { messages } from '../i18n/messages';
import { IntlTestProvider } from '../lib/testing';
import { useApiErrorText } from './api-error-text';
import {
  ApiError,
  apiFetch,
  NetworkError,
  RequestTimeoutError,
  SessionRefreshError,
} from './http-client';

const SERVER_FAILED = 'The server answered with an error. Try again a little later.';

function errorText(locale: Locale) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <IntlTestProvider locale={locale}>{children}</IntlTestProvider>
  );
  return renderHook(() => useApiErrorText(), { wrapper }).result.current;
}

describe('errors.api catalog', () => {
  it.each(['en', 'ru'] as const)('%s has a text for every api error code', (locale) => {
    const api = messages[locale].errors.api as Record<string, Record<string, string>>;
    for (const code of ERROR_CODES) {
      const [domain = '', reason = ''] = code.split('.');
      expect(api[domain]?.[reason], `${locale} errors.api.${code}`).toBeTruthy();
    }
  });
});

describe('useApiErrorText', () => {
  it('translates a code into the interface language', () => {
    expect(errorText('en')({ code: 'project.key_taken' })).toBe(
      'This key is already taken. Choose another one.',
    );
    expect(errorText('ru')({ code: 'project.key_taken' })).toBe(
      'Этот ключ уже занят — придумайте другой',
    );
  });

  it('fills params, with Russian plurals', () => {
    const issue = { code: 'validation.too_short', params: { minimum: 5 }, message: 'x' };
    expect(errorText('en')(issue)).toBe('Must be at least 5 characters.');
    expect(errorText('ru')(issue)).toBe('Не короче 5 символов.');
  });

  it('reads the code of a whole api error', () => {
    const error = new ApiError(404, { statusCode: 404, code: 'workspace.not_found' });
    expect(errorText('ru')(error)).toBe('Пространство не найдено.');
  });

  it('falls back to the api message for an unknown code, then to the fallback code', () => {
    const t = errorText('en');
    expect(t({ code: 'future.code', message: 'Server text' })).toBe('Server text');
    expect(t({ code: 'future.code' }, 'invite.not_found')).toBe('Invitation not found');
    expect(t(new ApiError(500, 'not json'))).toBe(SERVER_FAILED);
  });

  it('asks to check the connection when the api has not answered', () => {
    const t = errorText('en');
    const network = 'Check your internet connection and try again.';
    expect(t(new NetworkError('Failed to fetch'))).toBe(network);
    expect(t(new RequestTimeoutError(), 'project.create_forbidden')).toBe(network);
    expect(errorText('ru')(new NetworkError('Failed to fetch'))).toBe(
      'Проверьте подключение к сети и попробуйте ещё раз.',
    );

    const ownLimit = Object.assign(new Error('Send timed out'), { name: 'TimeoutError' });
    expect(t(ownLimit)).toBe(network);

    // The refresh of the session got no usable answer: the network is to blame only when offline.
    expect(t(new SessionRefreshError())).toBe(SERVER_FAILED);
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });
    onlineManager.setOnline(false);
    expect(t(new SessionRefreshError())).toBe(network);
  });

  describe('of a request through apiFetch', () => {
    const failureOf = async (answer: () => Response) => {
      server.use(http.post('*/api/things', answer));
      return apiFetch('/api/things', { method: 'POST' }).then(
        () => undefined,
        (error: unknown) => error,
      );
    };

    it.each([
      ['no answer', () => HttpResponse.error(), 'Check your internet connection and try again.'],
      ['an answer that cannot be read', () => new HttpResponse('{"id":'), SERVER_FAILED],
    ])('%s', async (_name, answer, text) => {
      expect(errorText('en')(await failureOf(answer))).toBe(text);
    });

    it('a body cut off on the way', async () => {
      const response = new Response('{}');
      vi.spyOn(response, 'text').mockRejectedValue(new TypeError('network error'));
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      const error: unknown = await apiFetch('/api/things').catch((caught: unknown) => caught);
      expect(errorText('en')(error)).toBe('Check your internet connection and try again.');
    });

    it('a mistake in our own code', () => {
      expect(errorText('en')(new TypeError('x is not a function'))).toBe(SERVER_FAILED);
    });
  });
});
