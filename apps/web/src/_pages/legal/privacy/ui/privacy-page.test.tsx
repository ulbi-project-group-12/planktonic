import { createHash } from 'node:crypto';
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PRIVACY_POLICY_VERSION, PRIVACY_POLICY_VERSIONS } from '@app/contracts';
import { PROJECT_REPOSITORY_URL } from '@/shared/config';
import { LOCALES } from '@/shared/i18n';
import { renderWithIntl } from '@/shared/lib/testing';
import en from '../../../../../messages/en/legal.json';
import ru from '../../../../../messages/ru/legal.json';
import { PrivacyPage } from './privacy-page';

const texts = { en, ru };

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/privacy',
  useSearchParams: () => new URLSearchParams(),
}));

/**
 * The text of each published version. A changed text fails here: put a new version at the front of
 * `PRIVACY_POLICY_VERSIONS` (packages/contracts/src/legal.ts) and add its hash; never edit the hash
 * of a version people have already accepted.
 */
const TEXT_HASHES: Record<(typeof PRIVACY_POLICY_VERSIONS)[number], string> = {
  '2027-01-02': '919bb915b142b8c242d3c0dedf99914603893c30119b6cb685500fbab659ea5d',
};

const policyText = () => LOCALES.map((locale) => texts[locale].privacy);

function strings(node: object): string[] {
  return Object.values(node).flatMap((value: unknown) =>
    typeof value === 'string' ? [value] : strings(value as object),
  );
}

describe.each(LOCALES)('the privacy policy (%s)', (locale) => {
  it('shows the version, one main heading and every sentence of the catalog', () => {
    const { container } = renderWithIntl(<PrivacyPage />, { locale });
    const { title, version, sections } = texts[locale].privacy;

    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title);
    expect(
      screen.getByText(version.replace('{version}', PRIVACY_POLICY_VERSION)),
    ).toBeInTheDocument();
    for (const sentence of strings(sections)) {
      expect(container).toHaveTextContent(sentence.replace(/<\/?repo>/g, ''));
    }
  });

  it('gives the public repository as the only contact', () => {
    renderWithIntl(<PrivacyPage />, { locale });

    const outside = screen
      .getAllByRole('link')
      .filter((link) => link.getAttribute('target') === '_blank');
    expect(outside).toHaveLength(2);
    for (const link of outside) expect(link).toHaveAttribute('href', PROJECT_REPOSITORY_URL);
  });

  it('names no supplier, address or email, which nobody has confirmed', () => {
    const text = strings(texts[locale]).join('\n');
    expect(text).not.toMatch(/\S+@\S+|\b\d{1,3}(?:\.\d{1,3}){3}\b|https?:/);
    expect(text).not.toMatch(
      /cloudflare|resend|openai|anthropic|claude|openrouter|hetzner|digitalocean|amazon|\baws\b|glitchtip|sentry|grafana|livekit/i,
    );
  });
});

it('changes the text only together with its version', () => {
  const hash = createHash('sha256').update(JSON.stringify(policyText())).digest('hex');
  expect(hash).toBe(TEXT_HASHES[PRIVACY_POLICY_VERSION]);
});
