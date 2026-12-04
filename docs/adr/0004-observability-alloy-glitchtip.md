# ADR-0004: Observability — Grafana Alloy instead of Promtail, GlitchTip as the Sentry backend

- **Status:** Accepted
- **Date:** 2026-12-04
- **Participants:** lead (decision delegated to the lead's agent session on 2026-12-04, without a question to the course organizers)
- **Ticket:** UL-167 (implemented by UL-170 logs, UL-175 GlitchTip, UL-176/UL-177 SDKs)

## Context

The ТЗ lists the production stack «Loki — логирование, prometheus, promtail, grafana, node_exporter,
cadvisor» and, for the frontend, «sentry для логирования, можно glitchtip как альтернативу».

- **Promtail is end of life.** Grafana deprecated it with Loki 3.4 (2025-02-13, LTS with security
  fixes only) and ended it on **2026-03-02**: no further support or updates. The current Loki and
  Alloy docs say Promtail is «no longer maintained» and that Promtail users «must migrate to Alloy»;
  all new log-collection features land in Alloy.
- **Sentry SaaS** is not usable for us (its UI is unreachable from Russia, see architecture §16), and
  the ТЗ already allows GlitchTip, which speaks the Sentry protocol, so the same `@sentry/*` SDKs work.

UL-167 originally planned to ask the organizers first. On 2026-12-04 the lead decided not to ask and
to record the decision here instead; the research behind it is in the lead's reports
(`ul167-promtail-vs-alloy-research-2026-12-04.md`, `phase4-observability-research-2026-12-04.md`).

## Decision

| #   | Decision                                                                                                                                                                                                                                    | Reason                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | **Grafana Alloy** (pinned v1.2x) ships container logs to Loki. Alloy fills the role the ТЗ gives to «promtail»; Loki, Prometheus, Grafana, node_exporter and cAdvisor stay exactly as the ТЗ lists them.                                    | Vendor-designated replacement for an EOL component; same Docker discovery, pipeline stages and positions file. |
| 2   | Native Alloy config (`discovery.docker` → `loki.source.docker` → `loki.process` → `loki.write`) committed in `infra/`. `alloy convert --source-format=promtail` may be used once to bootstrap, never `--config.format=promtail` at runtime. | Grafana calls runtime Promtail-format configs a temporary transition step.                                     |
| 3   | Loki labels stay low-cardinality: `service`, `instance` (and `level`). `requestId`, `userId` go to structured metadata. Loki retention is enabled explicitly.                                                                               | Label cardinality limits; Loki keeps logs forever by default; small VPS disk.                                  |
| 4   | **GlitchTip 6** (self-hosted, all-in-one container) receives errors from `@sentry/nestjs` and `@sentry/nextjs`.                                                                                                                             | Allowed by the ТЗ; Sentry SaaS unreachable; one small container on the shared VPS.                             |

## Consequences

- A reviewer checking the ТЗ against the stack sees «promtail» → Alloy; this ADR is the link to give.
- Alloy's own metrics differ from Promtail's, so community «Promtail» dashboards don't apply; Grafana
  provisioning (UL-172) uses Loki/Alloy dashboards.
- Alloy needs the Docker socket (container discovery and log reading). Mounting it `:ro` only
  protects the socket file: the Docker API behind it stays fully usable, so a compromised Alloy
  could read every container's environment and start containers. This is the same accepted gap as
  Traefik, Prometheus and cAdvisor ([prod-compose.md, «Known gaps»](../prod-compose.md#known-gaps)):
  Alloy is not reachable from outside, and the planned socket proxy limited to read-only container
  queries will serve it too. UL-170 lists Alloy in that section.
- Alloy needs a persistent `--storage.path` for its positions file, or logs are re-ingested after a
  restart.
- GlitchTip implements the Sentry ingest API but not every Sentry product feature (performance,
  replays); UL-176/UL-177 rely only on error events, releases and source maps.

## Rejected options

- **Promtail as listed in the ТЗ (last release).** Matches the wording, but puts a frozen,
  unmaintained agent with a Docker-socket mount into production: no fixes for its base image or Go
  runtime (Grafana already had to rebase its image in 3.3.1 for critical security issues), and no
  guarantee it keeps up with Loki 3.7+.
- **Alloy running a Promtail-format config (`--config.format=promtail`).** Keeps the «promtail» file
  but converts it on every start, with documented conversion gaps; Grafana describes it as a
  temporary migration step only.
- **Asking the organizers first.** The ТЗ already allows GlitchTip, and for Promtail the vendor's EOL
  leaves no realistic alternative; the lead chose to decide and document instead of waiting.
- **Sentry SaaS.** Unreachable from Russia for part of the team; GlitchTip is explicitly allowed.

## Deferred / open questions

- GlitchTip database: separate database in the shared Postgres vs its own container — decided in the
  UL-175 PR.
- Alerting rules on logs and metrics — phase 14 (UL-429, UL-430).

## Sources

- Grafana Loki 3.4 release blog, «Promtail merging into Alloy» (2025-02-13):
  https://grafana.com/blog/2025/02/13/grafana-loki-3-4-standardized-storage-config-sizing-guidance-and-promtail-merging-into-alloy/
- Loki docs, Promtail (EOL notice): https://grafana.com/docs/loki/latest/send-data/promtail/
- Alloy docs, Migrate from Promtail: https://grafana.com/docs/alloy/latest/set-up/migrate/from-promtail/
- Alloy `loki.source.docker`: https://grafana.com/docs/alloy/latest/reference/components/loki/loki.source.docker/
- Loki retention: https://grafana.com/docs/loki/latest/operations/storage/retention/
- Loki release notes 3.3 (Promtail base image change): https://grafana.com/docs/loki/v3.7.x/release-notes/v3-3/
- Big Bang ADR 0004, Alloy replacing Promtail: https://docs-bigbang.dso.mil/latest/docs/adrs/0004-alloy-replacing-promtail/
- GlitchTip 6 release: https://glitchtip.com/blog/2026-02-03-glitchtip-6-released
