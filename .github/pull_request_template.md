<!--
Title: include the ticket key, e.g. `feat(web): channel list (UL-12)`.
No ticket? Add `[no-ticket]` to the title instead.
The squash commit on main uses the PR title, so make it a good commit subject.
-->

## Ticket

UL-

## Summary

<!-- What changes and why, in a few lines. -->

## Done when…

<!-- Copy the ticket's definition-of-done lines and tick them off. -->

- [ ]
- [ ]
- [ ]

## How to test

<!-- Commands to run, screens to open, expected result. -->

## Review rules

- Keep the PR at about 400 changed lines or fewer (lockfile and generated code excluded). CI warns above 600.
- One ticket = one PR.
- CodeRabbit is the AI first-pass reviewer: it comments in Russian on every non-draft PR. Answer or
  resolve each of its comments before asking a teammate to review. Its review never replaces the
  required human approval.
- CI must be green: lint, typecheck, test, build, name-guard, steiger, storybook, integration,
  e2e-changes, e2e, e2e-multi (`integration` and the last two are skipped when nothing they cover changed).
