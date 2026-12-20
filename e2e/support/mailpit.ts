import { expect } from '@playwright/test';

/**
 * Reads letters back from the loopback Mailpit the e2e api is pinned to (scripts/e2e.mjs). The
 * api answers only on this machine, and MP_MAX_MESSAGES keeps the box small, so listing then
 * filtering is enough — no search syntax needed.
 */
const apiUrl = process.env.E2E_MAILPIT_API_URL ?? 'http://127.0.0.1:58025';

interface MailpitMessageSummary {
  ID: string;
  To: { Address: string }[];
}

interface MailpitMessage {
  HTML: string;
  Text: string;
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Mailpit answered ${String(response.status)} for ${url}`);
  return (await response.json()) as T;
}

/**
 * The first value `extract` finds in the letters to `email`, newest letter first, polled until one
 * arrives: the api sends after answering (sign-in) or after committing (registration), so the
 * letter is not in the box synchronously. The poll has an explicit timeout instead of a fixed
 * sleep, so a fast letter is read at once and a lost one fails in 15 s.
 */
async function latestOf(
  email: string,
  what: string,
  extract: (letter: MailpitMessage) => string | undefined,
): Promise<string> {
  let found: string | undefined;
  await expect
    .poll(
      async () => {
        const list = await fetchJson<{ messages?: MailpitMessageSummary[] }>(
          `${apiUrl}/api/v1/messages?limit=50`,
        );
        const summaries = (list.messages ?? []).filter((message) =>
          message.To.some((to) => to.Address.toLowerCase() === email.toLowerCase()),
        );
        // Mailpit lists the newest letter first, and a resend supersedes the older links.
        for (const summary of summaries) {
          const letter = await fetchJson<MailpitMessage>(`${apiUrl}/api/v1/message/${summary.ID}`);
          found = extract(letter);
          if (found !== undefined) return true;
        }
        return false;
      },
      {
        message: `${what} for ${email} in Mailpit`,
        timeout: 15_000,
        intervals: [500, 1_000, 2_000],
      },
    )
    .toBe(true);
  if (found === undefined) throw new Error(`No ${what} for ${email} in Mailpit`);
  return found;
}

function linkPattern(path: string): RegExp {
  return new RegExp(`https?:\\/\\/[^\\s"'<>]+${path}#[A-Za-z0-9_-]{43}`);
}

/**
 * The newest link for `path` the letter to `email` carries. The token is in the fragment of the
 * link, exactly as the browser would receive it.
 */
async function latestLinkOf(email: string, path: string): Promise<string> {
  const pattern = linkPattern(path);
  return latestOf(email, `a ${path} letter`, (letter) => pattern.exec(letter.HTML)?.[0]);
}

/** The newest verification link sent to `email`, as a path with its secret hash fragment. */
export async function verificationLinkOf(email: string): Promise<string> {
  return latestLinkOf(email, '/verify-email');
}

/** The newest passwordless sign-in link sent to `email`, as a path with its secret hash fragment. */
export async function signInLinkOf(email: string): Promise<string> {
  return latestLinkOf(email, '/login/link');
}

/**
 * The 6-digit code of the newest passwordless sign-in letter to `email`. The plain-text part has
 * the code on a line of its own; only a letter that also carries a sign-in link counts, so the
 * registration letter to the same address is never mistaken for it.
 */
export async function signInCodeOf(email: string): Promise<string> {
  const link = linkPattern('/login/link');
  return latestOf(email, 'a sign-in code letter', (letter) =>
    link.test(letter.Text) ? /^\s*(\d{6})\s*$/m.exec(letter.Text)?.[1] : undefined,
  );
}

/** The newest password-reset link sent to `email`, as a path with its secret hash fragment. */
export async function passwordResetLinkOf(email: string): Promise<string> {
  return latestLinkOf(email, '/reset-password');
}

/**
 * Waits for the password-changed notice to `email`. The notice is mailed fire-and-forget after
 * the reset commits, so a test that does not wait for it can end with a letter still in flight —
 * and the next registration's verification letter then competes with it for a cold local Mailpit
 * SMTP handshake and can outlast the api's mail timeout.
 */
export async function passwordChangedNoticeOf(email: string): Promise<string> {
  return latestOf(email, 'a password-changed notice', (letter) =>
    letter.Text.includes('password was changed') || letter.Text.includes('was just changed')
      ? letter.Text
      : undefined,
  );
}

export async function twoFactorRecoveryCancelLinkOf(email: string): Promise<string> {
  return latestLinkOf(email, '/login/two-factor/recovery/cancel');
}

export async function twoFactorRecoveryCompletionTextOf(email: string): Promise<string> {
  return latestOf(email, 'a two-factor recovery completion letter', (letter) =>
    letter.Text.includes('every session') ? letter.Text : undefined,
  );
}
