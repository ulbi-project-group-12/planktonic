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
 * The newest link for `path` the letter to `email` carries, polled until it arrives: the api
 * sends after committing the registration, so the letter is not in the box synchronously. The
 * token is in the fragment of the link, exactly as the browser would receive it.
 */
async function latestLinkOf(email: string, path: string): Promise<string> {
  let href: string | undefined;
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
          const pattern = new RegExp(`https?:\\/\\/[^\\s"'<>]+${path}#[A-Za-z0-9_-]{43}`);
          const match = pattern.exec(letter.HTML);
          if (match) {
            href = match[0];
            return true;
          }
        }
        return false;
      },
      { timeout: 15_000, intervals: [500, 1_000, 2_000] },
    )
    .toBe(true);
  if (!href) throw new Error(`No ${path} letter for ${email} in Mailpit`);
  return href;
}

/** The newest verification link sent to `email`, as a path with its secret hash fragment. */
export async function verificationLinkOf(email: string): Promise<string> {
  return latestLinkOf(email, '/verify-email');
}

/** The newest passwordless sign-in link sent to `email`, as a path with its secret hash fragment. */
export async function signInLinkOf(email: string): Promise<string> {
  return latestLinkOf(email, '/login/link');
}
