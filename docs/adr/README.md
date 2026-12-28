# Architecture Decision Records

An ADR is a short record of one architectural decision: the context, what we chose, what we rejected and why, and the consequences. ADRs go through a normal PR; a mismatch between the code and an accepted ADR is a bug in one of the two. For how the pieces fit together, read the [architecture overview](../architecture.md) first.

## Numbering

- File name: `NNNN-kebab-case-title.md`, a four-digit number and an English slug (`0003-data-model.md`).
- Numbers are never reused. A number is taken when the ticket that will write the ADR is created, so ADRs may be merged out of order.
- An accepted ADR is not rewritten. To change a decision, write a new ADR and set the old one to `Superseded by ADR-NNNN`.
- Status: `Proposed` → `Accepted` (the lead accepts it, in the PR or in its ticket) → `Superseded by ADR-NNNN` or `Deprecated`.
- Prose may be in Russian, like the tracker docs; identifiers, table and column names stay in English.

## Index

| ADR                                               | Title                                                     | Status   | Ticket  |
| ------------------------------------------------- | --------------------------------------------------------- | -------- | ------- |
| [0001](0001-realtime-protocol.md)                 | Realtime protocol (§4 superseded by 0006)                 | Accepted | UL-134  |
| [0002](0002-permission-model.md)                  | Permission model                                          | Accepted | UL-136  |
| [0003](0003-data-model.md)                        | Data model                                                | Accepted | UL-212  |
| [0004](0004-observability-alloy-glitchtip.md)     | Observability (Alloy / GlitchTip)                         | Accepted | UL-167  |
| [0005](0005-internationalization.md)              | Internationalization                                      | Proposed | UL-450  |
| [0006](0006-channel-event-delivery.md)            | Channel event delivery by readers                         | Accepted | UL-185  |
| [0007](0007-platform-admin.md)                    | Platform administrator                                    | Proposed | UL-540  |
| [0008](0008-native-refresh-tokens.md)             | Refresh tokens of the native apps                         | Proposed | UL-492  |
| [0009](0009-unread-without-own-messages.md)       | Unread without own messages                               | Proposed | UL-787  |
| [0010](0010-voice-access-revocation.md)           | Durable voice access revocation and generation identities | Proposed | UL-767  |
| [0011](0011-repository-visibility.md)             | Who sees the data of a connected repository               | Accepted | UL-315  |
| [0012](0012-reused-key-of-a-scheduled-message.md) | A repeated key that went out as a scheduled message       | Proposed | UL-1051 |

The index lists every file in this folder and nothing else: no number is reserved without a file
today. `Proposed` ADRs are written and merged but not yet accepted by the lead; until then the
code may already follow them (0005, 0007, 0008, 0009 and 0012 do).

> UL-167 and UL-170 used to call the observability ADR "ADR-0003". That number belongs to the data model (UL-212, created first), so observability is ADR-0004.

## Template

```markdown
# ADR-NNNN: <title>

- **Status:** Proposed
- **Date:** YYYY-MM-DD
- **Participants:** <who decided>
- **Ticket:** UL-n

## Context

Why the decision is needed now; links to STACK sections, tickets and meetings.

## Decision

What we chose. One subsection or table row per decision, each with a one-line reason.

## Consequences

What becomes easier or harder; what other tickets must now do.

## Rejected options

Each option with the reason it was rejected, so the question is answered by a link instead of a new debate.

## Deferred / open questions

What is not decided yet, why, and which ticket revisits it.
```
