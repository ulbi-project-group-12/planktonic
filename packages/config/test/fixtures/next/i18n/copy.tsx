// i18n/no-jsx-text (UL-457): each line marked `hit` is reported, every other line is allowed.
declare function t(key: string): string;
declare function Avatar(props: { alt: string; title: string; src: string }): JSX.Element;

export function Copy({ count, name }: { count: number; name: string }) {
  return (
    <section>
      <h2>Settings</h2>
      {'Save'}
      {`Cancel`}
      <input placeholder="Search" aria-label={'Search'} />
      <Avatar alt="Avatar" title={`Photo`} src="/a.png" />
      <p>
        {t('greeting')} {name} · {count} — 42% → / ✓
      </p>
      <span aria-hidden>pl</span>
      <span aria-hidden="true">
        <b>A</b>
      </span>
      <span aria-hidden={'true'}>B</span>
      <span aria-hidden="false">Shown</span>
      <span aria-hidden={false}>Read</span>
      <div className="text-lg" data-state="open" id="main" lang="en" />
      <input type="text" name="email" />
    </section>
  );
}
