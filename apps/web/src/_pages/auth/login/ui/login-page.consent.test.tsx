import { beforeEach, expect, it, vi } from 'vitest';
import { renderWithApi } from '@/shared/lib/testing';
import { LoginPage } from './login-page';

const button = vi.hoisted(() => vi.fn<(props: { consent?: unknown }) => null>(() => null));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/features/google-sign-in', () => ({ GoogleSignIn: button }));
vi.mock('@/features/apple-sign-in', () => ({ AppleSignIn: button }));

beforeEach(() => {
  button.mockClear();
});

it('gives Google and Apple no consent: nobody is asked here (UL-956)', () => {
  renderWithApi(<LoginPage providers={{ google: true, apple: true }} />);

  const consent = undefined;
  expect(button.mock.calls.map(([props]) => props.consent)).toEqual([consent, consent]);
});
