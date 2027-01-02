import { beforeEach, expect, it, vi } from 'vitest';
import { PRIVACY_POLICY_VERSION, TERMS_VERSION } from '@app/contracts';
import { renderWithApi } from '@/shared/lib/testing';
import { RegisterPage } from './register-page';

const button = vi.hoisted(() => vi.fn<(props: { consent?: unknown }) => null>(() => null));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/features/google-sign-in', () => ({ GoogleSignIn: button }));
vi.mock('@/features/apple-sign-in', () => ({ AppleSignIn: button }));

// Radix sizes the form's checkbox with ResizeObserver, which jsdom lacks.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

beforeEach(() => {
  button.mockClear();
});

it('gives Google and Apple the versions of the texts it shows (UL-956)', () => {
  renderWithApi(<RegisterPage providers={{ google: true, apple: true }} />);

  const consent = { privacyPolicyVersion: PRIVACY_POLICY_VERSION, termsVersion: TERMS_VERSION };
  expect(button.mock.calls.map(([props]) => props.consent)).toEqual([consent, consent]);
});
