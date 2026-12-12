# Claude Code

The project rules for every assistant are in `AGENTS.md`. Put shared rules there, not here.

@../AGENTS.md

<!-- GSD:workflow-start source:GSD defaults -->

## GSD Workflow (optional for the team)

GSD is optional (team process doc §12, kept outside the repository by the lead). One hard rule: **only the lead changes `.planning/` on `main`** — CODEOWNERS enforces it. Phase owners edit only their own `.planning/phases/<N>-…` directory on their phase branch; anyone else works on a short `feat/UL-n-…` / `fix/UL-n-…` branch.

Useful entry points:
- `/gsd-quick` for one ticket on your own branch (atomic commits, does not touch the shared roadmap)
- `/gsd-debug` for investigation and bug fixing
- `/gsd-pr-branch` before opening a PR, to drop `.planning/` commits
- Phase owners: `/gsd-plan-phase`, `/gsd-execute-phase`, `/gsd-code-review`, `/gsd-verify-work` for their phase on its phase branch
<!-- GSD:workflow-end -->
