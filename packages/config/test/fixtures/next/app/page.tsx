'use client';

async function save(): Promise<void> {
  await Promise.resolve();
}

// Stands in for next-intl's t(): UI text comes from the dictionaries.
function t(key: string): string {
  return key;
}

export default function Page() {
  return (
    <main>
      <h1>{t('settings.title')}</h1>
      <button
        type="button"
        onClick={async () => {
          await save();
        }}
      >
        {t('actions.save')}
      </button>
    </main>
  );
}
