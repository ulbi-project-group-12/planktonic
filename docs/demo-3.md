# Demo 3: the script

The step-by-step script for the final demo: who clicks what, under which account, on which data,
how long each step takes, and what to do when a step fails. The bug bash (UL-435, checklist in
[bug-bash.md](bug-bash.md)) and the rehearsal on production (UL-437) follow it.

**State of this file.** It describes what `main` can show today. A step that needs work still in
progress is kept in its place in the story and marked **Not on `main` yet** with the tickets that
bring it, so the script is complete once they merge; update the step then. The minutes are
estimates: the rehearsal (UL-437) replaces them with timed ones.

## The story

The end-to-end scenario of the brief, in the order the brief gives it:

> create a workspace → invite a second person → create a project and a channel → exchange
> messages → create a task from the discussion → take it to done

then GitHub (a PR moves the task), notifications, standups, decisions and the AI assistant, and
at the end what makes the product reliable: a long channel, rate limits, access refusals, an alert
and a release by a button.

## People and accounts

Passwords are never written here; the lead says where they are kept.

| Role on screen | Who                           | Account                          | Window                                     |
| -------------- | ----------------------------- | -------------------------------- | ------------------------------------------ |
| **Presenter**  | the lead                      | `demo-owner` (workspace `OWNER`) | Browser window A, left half of the screen  |
| **Teammate**   | a second team member          | `demo-member` (`MEMBER`)         | Browser window B (another browser profile) |
| **Operator**   | a third person, off the stage | GitHub, Grafana, a terminal      | Shared only when a step says so            |

Windows A and B are two browser profiles (or one normal and one private window), so they hold
two separate sessions. The production api runs two replicas behind a sticky cookie, so the two
windows usually sit on different replicas; that is what step 4 shows.

## Before the demo

Prepare on production (or on the stand, see "Where to run it"), at the latest the day before:

| Data                                        | How                                                                                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Accounts `demo-owner` and `demo-member`     | Registered through `/register` and email-verified. `demo-member` is **not** in the demo workspace yet: step 2 invites them.                                              |
| A spare workspace `demo-backup`             | Owned by `demo-owner`, already with `demo-member`, a project, a channel with a short discussion and one task created from a message. Every fallback below can jump here. |
| A private channel `secret` in `demo-backup` | Created by `demo-owner`, **without** `demo-member`. Its URL is copied for the access-refusal step.                                                                       |
| A long channel                              | See "Final features" below: on the stand by the seed, on production only by the lead's decision (UL-425).                                                                |
| Recorded fallbacks                          | `pnpm demo:walk --walk onboarding` on the stand (video and click-through, [tools/demo-walk](../tools/demo-walk/README.md)). Keep the files on the presenter's laptop.    |
| A release draft                             | GitHub → Releases → a draft for the release tag, ready to publish (step F5).                                                                                             |
| Grafana                                     | The operator is signed in at `https://grafana.<domain>` with the api dashboard open.                                                                                     |

The development seed (`pnpm db:seed`, its `owner@` / `member@` accounts) refuses
`NODE_ENV=production` on purpose: production data is created through the product itself.

## Where to run it

- **Production**, the default: the brief asks for the app deployed on a server. Prototype routes
  are off there (`ENABLE_PROTOTYPES` empty), which is what the audience should see.
- **The stand** (`tools/demo-walk/stand.sh up`: web, two api replicas, Traefik on one machine) if
  production is down. The same steps work there with the seed accounts.

## Steps

Times are estimates; the total target is 20–25 minutes with questions afterwards.

| #   | Step                            | Who                 | Minutes |
| --- | ------------------------------- | ------------------- | ------- |
| 1   | Sign in                         | Presenter           | 1       |
| 2   | Workspace and invite            | Presenter, Teammate | 2       |
| 3   | Project and channel             | Presenter           | 1.5     |
| 4   | Messages between two people     | both                | 3       |
| 5   | Task from a message             | Presenter           | 2       |
| 6   | Take the task to done           | Teammate            | 2       |
| 7   | GitHub: PR moves the task       | Teammate, Operator  | 3       |
| 8   | Notifications, unread, presence | both                | 2       |
| 9   | Standups, decisions, search, AI | Presenter           | 3       |
| F   | Final features (F1–F5)          | Presenter, Operator | 5       |

### 1. Sign in — 1 min

- **Presenter, window A:** open the landing page, **Sign in**, sign in as `demo-owner`. If 2FA is
  on for the account, enter the code from the authenticator.
- **Audience sees:** the landing page, the sign-in form, the workspace list.
- **Fallback:** if sign-in fails, open the onboarding video at its sign-in beat, then continue on
  the stand.

### 2. Workspace and invite — 2 min

- **Presenter, window A:** **Create workspace** (`/workspaces/create`), name it, open
  **Members**, create an invite link and paste it into window B.
- **Teammate, window B:** signed in as `demo-member`, open the link and accept it.
- **Audience sees:** the new workspace; `demo-member` appears in the members list; opening the
  same link again says it is already used.
- **Fallback:** the onboarding walk shows exactly this (registration → workspace → invite by
  link → the guest joins → the used link). Or switch both windows to `demo-backup`.

### 3. Project and channel — 1.5 min

- **Presenter, window A:** **Create project** with the key `DEMO`, add `demo-member` on the
  project's **Members** page, then **Create channel** `bugs` (public).
- **Audience sees:** the project page and the channel in the sidebar of both windows.
- **Fallback:** switch to the project and channel of `demo-backup`.

### 4. Messages between two people — 3 min

- **Teammate, window B:** in `bugs`, write about a bug ("the login button does nothing on
  Safari"). **Presenter, window A:** answer. Edit one message, delete another.
- **Presenter:** open a direct message to `demo-member` from the members list and send one line;
  it appears in window B.
- **Audience sees:** messages arrive in the other window at once, in the same order on both
  sides; edits and deletes follow live. The two windows are served by two api replicas, so the
  message crossed between them through Redis ([ADR-0006](adr/0006-channel-event-delivery.md)).
- **Show reliability (optional, 30 s):** in window B, DevTools → Network → **Offline**, send a
  message: it fails fast and offers **Retry**; back **Online**, **Retry** sends it once. Messages
  written in A meanwhile appear in B after the reconnect, without duplicates.
- **Fallback:** if live delivery stalls, reload window B: the feed catches up from the server by
  `seq`, so nothing is lost. If the network is the problem, Socket.IO falls back to long-polling
  and messages still arrive, only slower.
- **Optional, 30 s each:** type `@` in the composer and pick `demo-member` from the suggestions:
  the mention is highlighted in the feed (UL-253). Pin the bug message and open **Pinned**
  (UL-248). Forward it into the direct message with `demo-member` (UL-200).
- **Not on `main` yet:** threads (UL-242) and reactions (UL-246).

### 5. Task from a message — 2 min

- **Presenter, window A:** on the bug message, **Create task**, pick project `DEMO`, keep the
  prefilled title, create it.
- **Audience sees:** the message now carries the task's plaque with its key (`DEMO-1`); the task
  opens by its key; the card shows the source message, and the link goes back to it in the
  channel.
- **Fallback:** the task created from a message in `demo-backup`.

### 6. Take the task to done — 2 min

- **Teammate, window B:** open `DEMO-1` (from the plaque on the message, or the project's
  **Tasks** page). In the card set **Assignee** to `demo-member` (UL-278), then **Status** to
  **Done** (UL-280). Optionally set a **Priority** and a **Due** date (UL-279), or edit the title
  (UL-277).
- **Audience sees:** each field saves on its own; the **History** tab of the card lists both
  changes, who made them and the value before and after (UL-282). **Presenter, window A:** reload
  the card: it shows the same assignee and status.
- **Not on `main` yet:** the project board with drag and drop and live moves (UL-293 to UL-299).
  When it merges, **Teammate** drags the card to **Done** instead and window A sees it move live.
- **Fallback:** the task created from a message in `demo-backup`, with the same fields.

### 7. GitHub: a PR moves the task — 3 min

- **On `main`:** only the rules that read a task key from a branch name or PR title (UL-324),
  with nothing yet that calls them from a webhook.
- **Not on `main` yet** (phase 10): the project's GitHub App installation (UL-313), recording the
  PR ↔ task link (UL-325), the automatic moves "PR opened → In
  review" and "merged → Done" (UL-326, UL-327), the PR message in the channel (UL-330, UL-331) and
  the PR in the task card (UL-333). The scenario's tests: UL-335, UL-336.
- **When they merge:** the **Teammate** opens a PR with `DEMO-1` in its title in the demo
  repository (prepared by the operator); the channel gets the PR message; after review the
  **Operator** merges it; the task moves to **Done** by itself and its history shows "GitHub" with
  the PR link.
- **Fallback:** the E2E video of UL-337 (staging, a real PR).

### 8. Notifications, unread, presence — 2 min

- **Today on `main`:** unread counters (UL-229, UL-230). **Teammate** posts in a channel; its
  counter in window A's sidebar grows live. The presenter opens the channel in a second tab of
  window A; reading it there clears the counter in the first tab too (`read:updated`).
- **Not on `main` yet:** the notification centre and its live badge (UL-341, UL-342), Telegram
  delivery (UL-356) and presence across several tabs (UL-237).
- **When they merge:** **Teammate** mentions the presenter; the badge lights up in window A;
  closing one of two tabs keeps the user online.

### 9. Standups, decisions, search, AI — 3 min

- **Not on `main` yet:** standups (UL-370 to UL-375), decisions (UL-377), search over readable
  channels only (UL-363, UL-381) and the AI assistant with citations (UL-397, UL-401, UL-403).
- **When they merge:** show yesterday's standup thread, save a message as a decision, search for
  the bug, ask the assistant "what did we decide about login?" and open its citations.

### F. Final features — 5 min

**F1. A long channel (1 min).** Open a channel with 10 000 messages and scroll from the bottom
to the top: the feed stays smooth and loads history in pages.

- On the stand: `pnpm db:seed:load` after `pnpm db:seed` (the load seed, UL-425) fills the
  channel `long-history` of workspace `dev` with 10 000 messages from 50 extra users; the same
  data as the load test ([load-test.md](load-test.md)). `SEED_MESSAGE_COUNT=10000 pnpm
db:seed:long-history` gives the messages without the extra users.
- On production: neither seed runs there (both refuse `NODE_ENV=production`), so show F1 on the
  stand.
- **Fallback:** a screen recording of the scroll made on the stand.

**F2. A limit (1 min).** Today on `main`: sign in as `demo-member` with a wrong password five
times; the next attempt answers **Too many login attempts** with the time to wait (`429`, code
`auth.too_many_login_attempts`, `retryAfterSeconds`).

- **Also on `main`:** the limit on sending messages (UL-417): more than 5 messages in 5 s (or 60
  in a minute) answer `429`, code `request.rate_limited`, with `retryAfterMs`. Paste six short
  messages quickly and show the sixth response in DevTools → Network.
- **Not on `main` yet:** the client's "retry in N s" (UL-419). When it merges, show the send
  limit in the composer instead of the login one.
- **Fallback:** the response in DevTools → Network.

**F3. Access refused (1 min).**

- **Teammate, window B:** open the copied URL of the private channel `secret`. The page shows
  "not found or no access", exactly as for a channel that does not exist: the server answers
  `404`, not `403`, so a stranger cannot even learn the channel exists (ADR-0002, rule P-4).
- **Presenter, window A:** **Settings → Devices**, revoke window B's session: window B is signed
  out at once and receives nothing more.
- **Fallback:** the `404` in DevTools → Network.

**F4. An alert (1 min).** **Operator** shares Grafana (`https://grafana.<domain>`), dashboard
**App by instance**: open connections, request rate, p95 duration, 5xx share and message send
latency for each api replica.

- **Not on `main` yet:** the 5xx-rate alert and its delivery channel (UL-429). When it merges,
  show a fired alert from the rehearsal and where it arrived.
- **Fallback:** a screenshot of the dashboard.

**F5. A release by a button (1 min).** **Operator** shares GitHub → Releases, publishes the
prepared draft. `release.yml` checks the tag, builds and pushes the images and deploys them to
production: migrate first, then the replicas one generation at a time, then a health check
([README, Releases](../README.md#releases), [server-setup.md](server-setup.md#deploys)).

- The run takes several minutes: publish it at the start of F, come back to the finished run at
  the end.
- **Fallback:** the run of the previous release in GitHub Actions.

## If something breaks

| Problem                              | Move                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Production does not answer           | Switch to the stand (started before the demo) and the seed accounts; say so out loud.             |
| One step fails                       | Its fallback above; then continue in `demo-backup`, which already holds the result of steps 2–5.  |
| The network in the room is bad       | Recorded fallbacks are local files. Live delivery degrades to long-polling, not to lost messages. |
| A question we cannot answer on stage | Write it down; answer in the final report (UL-438).                                               |

## After the demo

- Remove `demo-member` from `demo-backup` only if the lead wants a clean state; the accounts stay
  for the final report.
- Bugs found on stage go to the tracker with the bug template of the bug bash
  ([bug-bash.md](bug-bash.md)).
