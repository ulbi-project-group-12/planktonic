# ADR-0005: Internationalization

- **Status:** Proposed
- **Date:** 2026-11-30
- **Ticket:** UL-450 (epic `spec:i18n`, UL-449…UL-457)

## Context

The lead decided on 2026-11-30 that the whole web app is bilingual: English by default, Russian
complete; logs, system errors and server messages English only. Four sessions will translate
different areas in parallel right after the foundation lands, so catalogs must not conflict, and a
missing translation must fail CI rather than show up in production.

The app is Next.js 16 App Router with FSD, mostly client components, behind Traefik on several hosts
(app, staging, the apex landing). URLs carry no locale and should not start to: the landing lives at
`/` and every app route is already linked from emails and the tracker.

## Decision

- **next-intl** (4.15.1, pinned in the catalog), used **without i18n routing**: the locale comes from
  the request in `getRequestConfig` (`shared/i18n/request.ts`), not from a `[locale]` segment.
- Order: profile setting (UL-451) → cookie `locale` → `Accept-Language` → `en`.
- Catalogs: `apps/web/messages/<locale>/<namespace>.json`, one file per area (map in
  [docs/i18n.md](../i18n.md)); the English catalogs type every key through next-intl's `AppConfig`, and
  a test checks that Russian has the same keys and arguments.
- Formatting through next-intl's formatter with named, typed formats (`shared/i18n/formats.ts`).
- The switcher is a plain link to `GET /set-locale`, which sets the cookie and redirects back
  (works without JS, no client state).

## Alternatives

- **A typed dictionary per page, no library** (what UL-449 started with) — enough for one page, but
  no ICU plurals, no formatting, no provider for hundreds of client components.
- **react-i18next / i18next** — mature, but its Next.js App Router story is community wrappers; keys
  are typed only through extra declaration work; server components need manual instance plumbing.
- **Lingui / Paraglide** — compile-time extraction is attractive, but both add a build step (SWC/Vite
  plugin, CLI) to Next 16 + Turbopack + Storybook-Vite and change how every string is written.
- **next-intl with i18n routing (`/en/...`)** — gives per-language URLs and hreflang, but moves every
  route under `[locale]` and breaks existing links; not worth it for an app behind sign-in. Can be
  revisited for the landing alone if SEO needs it.

## Consequences

- The root layout reads the request (`getLocale`, `headers()`), so every route renders per request
  (`ƒ`), not statically. The app is mostly client-rendered behind sign-in, so the cost is small.
- The client receives the current locale's full catalogs through `NextIntlClientProvider`. If they
  grow large, pass only the namespaces a subtree needs.
- `global-error` renders outside the root layout, so it detects the language on the client (cookie,
  `navigator.languages`) and ships only the `errors` catalogs.
- next-intl brings `@parcel/watcher` for its optional message extractor; its install script is
  disabled in `allowBuilds` (we do not use the extractor).
