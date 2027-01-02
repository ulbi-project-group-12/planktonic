import Link from 'next/link';
import type { ReactNode } from 'react';
import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { PRIVACY_POLICY_VERSION } from '@app/contracts';
import { useTranslations } from 'next-intl';
import { LocaleSwitcher } from '@/features/locale-switch';
import { PROJECT_REPOSITORY_URL, routes } from '@/shared/config';
import { BrandMark, Link as UiLink, Typography } from '@/shared/ui';

/** The sections in reading order, each with its paragraphs; a test compares it with the catalog. */
const SECTIONS = [
  ['account', ['paragraph1', 'paragraph2', 'paragraph3', 'paragraph4']],
  ['security', ['paragraph1', 'paragraph2', 'paragraph3']],
  ['content', ['paragraph1', 'paragraph2', 'paragraph3', 'paragraph4', 'paragraph5']],
  [
    'recipients',
    [
      'paragraph1',
      'paragraph2',
      'paragraph3',
      'paragraph4',
      'paragraph5',
      'paragraph6',
      'paragraph7',
      'paragraph8',
    ],
  ],
  ['ai', ['paragraph1', 'paragraph2', 'paragraph3', 'paragraph4', 'paragraph5']],
  ['browser', ['paragraph1', 'paragraph2', 'paragraph3']],
  ['retention', ['paragraph1', 'paragraph2', 'paragraph3']],
  ['choices', ['paragraph1', 'paragraph2', 'paragraph3']],
  ['changes', ['paragraph1']],
] as const;

function repositoryLink(chunks: ReactNode) {
  return (
    <UiLink
      href={PROJECT_REPOSITORY_URL}
      target="_blank"
      rel="noopener noreferrer"
      variant="external"
    >
      {chunks}
    </UiLink>
  );
}

/**
 * The privacy policy, open to everyone. Every sentence must be true of the product as it is: who
 * changes what is stored, sent outside or deleted changes the text too, in both languages.
 *
 * Any change to the text needs a new version at the front of `PRIVACY_POLICY_VERSIONS` in the
 * contracts: a consent is stored with the version. The test holds the hash of each version's text.
 */
export function PrivacyPage() {
  const t = useTranslations('legal.privacy');
  return (
    <div className="min-h-dvh bg-surface">
      <header className="border-b border-line">
        <div className="mx-auto flex h-16 max-w-3xl items-center justify-between gap-4 px-4">
          <Link
            href={routes.home()}
            className="flex items-center gap-2 rounded-button px-1 py-1 text-fg-primary outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
          >
            <BrandMark className="size-8" />
            <span className="text-body font-bold">{PRODUCT_DISPLAY_NAME}</span>
          </Link>
          <LocaleSwitcher />
        </div>
      </header>
      <main className="mx-auto flex max-w-3xl flex-col gap-8 px-4 py-10">
        <div className="flex flex-col gap-3">
          <Typography as="h1" size="h1" weight="700">
            {t('title')}
          </Typography>
          <Typography as="p" size="body-s" color="text-secondary">
            {t('version', { version: PRIVACY_POLICY_VERSION })}
          </Typography>
          <Typography as="p" size="body">
            {t('intro', { product: PRODUCT_DISPLAY_NAME })}
          </Typography>
          <Typography as="p" size="body">
            {t.rich('operator', { repo: repositoryLink })}
          </Typography>
        </div>
        {SECTIONS.map(([section, paragraphs]) => (
          <section key={section} className="flex flex-col gap-3">
            <Typography as="h2" size="h4" weight="700">
              {t(`sections.${section}.title`)}
            </Typography>
            {paragraphs.map((paragraph) => (
              <Typography key={paragraph} as="p" size="body">
                {/* The keys come from the list above, so the typed key cannot be spelled here. */}
                {t.rich(`sections.${section}.${paragraph}` as 'sections.choices.paragraph2', {
                  repo: repositoryLink,
                })}
              </Typography>
            ))}
          </section>
        ))}
      </main>
    </div>
  );
}
