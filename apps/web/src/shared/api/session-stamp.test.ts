import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';
import { apiFetch } from './http-client';
import { getSessionStamp, refreshAccessToken, sessionStore, signIn, signOut } from './session';

const CREDENTIALS = { email: 'bob@example.com', password: 'password-123' };

describe('getSessionStamp', () => {
  it('stays through an ordinary token refresh', async () => {
    startTestSession();
    server.use(
      http.post('*/api/auth/refresh', () => HttpResponse.json({ accessToken: 'second-token' })),
    );
    const stamp = getSessionStamp();

    await expect(refreshAccessToken()).resolves.toBe('refreshed');

    expect(getSessionStamp()).toBe(stamp);
  });

  it('changes at the click on sign-out, before the server answers', async () => {
    startTestSession();
    const held = holdAnswer(() => HttpResponse.json({ ok: true }));
    server.use(http.post('*/api/auth/logout', held.handler));
    const stamp = getSessionStamp();

    const left = signOut();

    expect(getSessionStamp()).not.toBe(stamp);
    held.answer();
    await left;
  });

  it('changes after a sign-out in another tab', async () => {
    startTestSession();
    const stamp = getSessionStamp();

    await leaveFromAnotherTab();

    expect(getSessionStamp()).not.toBe(stamp);
  });

  it('changes after a rejected refresh', async () => {
    startTestSession();
    server.use(
      http.get('*/api/resource', () => new HttpResponse(null, { status: 401 })),
      http.post('*/api/auth/refresh', () => new HttpResponse(null, { status: 401 })),
    );
    const stamp = getSessionStamp();

    await expect(apiFetch('/api/resource')).rejects.toThrow();

    expect(sessionStore.getState().accessToken).toBeUndefined();
    expect(getSessionStamp()).not.toBe(stamp);
  });

  it('changes after a sign-in', async () => {
    startTestSession();
    const stamp = getSessionStamp();

    await signIn(CREDENTIALS);

    expect(getSessionStamp()).not.toBe(stamp);
  });

  it('does not abort a sign-in under way when the old session ends', async () => {
    startTestSession();
    const held = holdAnswer(() => HttpResponse.json({ accessToken: 'bob-token' }));
    server.use(http.post('*/api/auth/login', held.handler));

    const signedIn = signIn(CREDENTIALS);
    await held.asked;
    // What a rejected refresh of the old session does.
    sessionStore.setState({ accessToken: undefined });
    held.answer();
    await signedIn;

    await vi.waitFor(() => {
      expect(sessionStore.getState().accessToken).toBe('bob-token');
    });
  });
});
