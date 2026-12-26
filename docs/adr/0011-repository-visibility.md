# ADR-0011: Who sees the data of a connected repository

- **Status:** Proposed
- **Date:** 2026-12-26
- **Participants:** UL-315 implementation (decision draft for lead review)
- **Ticket:** UL-315
- **Related:** [ADR-0002](0002-permission-model.md) §3 (`project.repo.manage`, `project.repo.read`) and §4 (reading a channel), [ADR-0007](0007-platform-admin.md) §7 (support sessions). This ADR narrows `project.repo.read`; the rest of ADR-0002 stays as it is.

## Summary for the decision

The members of a project see its connected repository, or, when the project's admin chooses so, only
those members who can read its notification channel. Workspace owners and admins outside the project
manage the connection but see no pull request data, and the readers' own rights on GitHub are not
checked.

**This differs from the reference architecture** (`.planning/research/STACK.md` §8, "Private repos"),
which asks for all of it at once: reading the project, reading the notification channel and passing
`visibility`. Under it a project member outside a private notification channel never sees pull
request data. Here they do under `PROJECT`, the default, and do not under `CHANNEL`. Accepting this
ADR replaces that line; keeping the line means that only the `CHANNEL` rule remains.

## Context

A project has at most one connected repository (`project_repos`, UL-314). Its name, pull request
titles, authors and check results will appear in a channel message, on the task card, in the task
history, in search and in AI answers. The product requirement: the data of a private repository is
visible only to people who are allowed to see it, and connecting a repository does not open it to
the whole workspace.

ADR-0002 already limits this data to project members. Some projects need a narrower circle, and
GitHub does not decide who in this messenger sees what: the App only knows which repositories it was
installed on. So the rule is ours, and it has to be one rule for every place that shows the data.

## Decision

### 1. The rule

`AccessService.canSeeRepo(user, projectRepoId)` is true when all of these hold:

1. the account is active, and the person is a member of the workspace **and** of the repository's
   project. A workspace `OWNER` or `ADMIN` outside the project does not pass;
2. the connection's `visibility` admits them:

   | `project_repos.visibility` | Who                                                                                      |
   | -------------------------- | ---------------------------------------------------------------------------------------- |
   | `PROJECT` (default)        | every member of the project                                                              |
   | `CHANNEL`                  | those of them who can read the notification channel (`notify_channel_id`) by ADR-0002 §4 |

3. the session is not a support session (ADR-0007 §7), whoever it acts as.

`listRepoViewerIds(projectRepoId)` is the same rule as a list, for notifications and events.

### 2. The notification channel under `CHANNEL`

| Channel            | Who sees the repository | Reason                                                                                                                                                                                                       |
| ------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PRIVATE`          | its members             | The narrow mode.                                                                                                                                                                                             |
| `PUBLIC`           | every project member    | They all read that channel, and the pull request messages in it. The settings form must say so.                                                                                                              |
| gone (`NULL`)      | nobody                  | The circle was defined by a channel that no longer exists. Falling back to the project would widen access without anyone deciding it. An admin chooses a new channel or `PROJECT`.                           |
| archived           | its readers, as before  | Archiving keeps reading (ADR-0002 §5), and nobody can be invited to an archived `PRIVATE` channel while its members can still leave or be removed. Denying would hide nothing: they read the messages there. |
| of another project | nobody                  | The API never stores one; the rule does not rely on that.                                                                                                                                                    |

Every reader of the **current** notification channel therefore passes the rule under both values in
an ordinary session, so a pull request message in that channel needs no filter per person. Two cases
are outside this. A support session may read a `PUBLIC` channel (ADR-0007 §7) but never repository
data, so whatever attaches such data to a message must leave it out for support sessions itself
(UL-330). And readers of a former notification channel may not pass.

### 3. The answer is never kept

Each check reads the connection and the memberships from the database in one query, so a channel
from before a change is never combined with a membership from after it. There are two api replicas and
rights change between requests, so the answer is not cached in memory, in Redis or in a token. A
person removed from the project, the workspace or the private channel loses the data with their next
request. The check makes no call to GitHub.

### 4. Changing the setting

`PUT …/github/repository` takes an optional `visibility` (`PROJECT` when absent) and stores it in the
same insert, so a repository connected as `CHANNEL` is never visible to the whole project in
between. `PATCH …/github` changes it later and must name the repository it was chosen for (`repoId`):
if another one has been connected since, the answer is `409` and nothing changes. Both are under
`project.repo.manage`, checked before the transaction and again inside it under the locks of UL-314.
A project member without that right gets `403`, a person outside the project `404`.

### 5. What a person who does not pass is told

`GET …/github` answers `disconnected`, exactly as for a project without a repository, and the refused
writes answer the same with and without a connection. Those who hold `project.repo.manage` see the
connection itself (the repository's name and the setting) even when they do not pass the rule,
because they manage it. They get no pull request data that way, and the notification channel is named
only to someone who can read it.

### 6. Public repositories follow the same rule

`is_private` is not an input. Which task belongs to which pull request is the project's own
information even when the code is public, and a repository can change its visibility on GitHub at any
time.

## Consequences

- Everything that shows repository data asks this rule on the server: the task card's pull requests
  (UL-333), the task history (UL-329), linking by hand (UL-334), review requests (UL-339), link cards
  (UL-205), AI chunks (UL-395), numbers (UL-413) and notifications (UL-346). The channel message
  (UL-330) relies on §2: live data only in the current notification channel, and never for a support
  session.
- A narrower setting stops new reads at once. It does not take back what was already delivered:
  messages stay in the channels they were posted to.
- Moving the notification channel under `CHANNEL` moves the circle with it.
- The setting belongs to the connection. Disconnecting deletes it, and a new connection starts at
  `PROJECT` unless the request that connects says otherwise.
- Accepted risk: the reader's own rights on GitHub are not checked. Whoever connects a repository
  administers it on GitHub (UL-313) and thereby decides that the project may see it. The connection
  also outlives that person's GitHub rights; what keeps it alive is the App's installation.

## Rejected options

- **Compare with each reader's rights on GitHub.** Needs a linked GitHub account and a stored user
  token for everyone, and a call to GitHub on every card.
- **A softer rule for public repositories.** Two rules to test, and a repository made private on
  GitHub would stay open here until the next event.
- **Treat a missing notification channel as `PROJECT`.** Deleting a channel would widen access.
- **Workspace admins pass without project membership.** Contradicts ADR-0002 §3: they manage the
  project without reading its content.

## Deferred / open questions

- **`SELECTED`**, a hand-picked list of people: the model has no such list. A private channel gives
  the same circle today.
- Checking people's rights on GitHub itself stays open for the lead to revisit.
- The access suite over all GitHub routes is UL-424.
