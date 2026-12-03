import { VerifyEmailContent } from './verify-email-content';

export function VerifyEmailPage() {
  // The token arrives in the fragment, which only the browser sees: the first render is the
  // spinner everywhere, and the content decides after hydration — no search params involved.
  return <VerifyEmailContent />;
}
