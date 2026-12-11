# Bug bash: checklist, zones and the bug template

How the team runs the bug bash before release 1.0 (UL-435): one participant per zone, each zone
an end-to-end piece of the brief, every bug filed with the same template and a priority by the
same rule. The steps come from the demo script ([demo-3.md](demo-3.md)) and the brief's
end-to-end scenario; the access checks follow ADR-0002.

## The session

| What       | Value                                                                                                                                                           |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| When       | Set by the lead and announced in the team chat (UL-435). Two hours: 90 min testing, 30 min triage.                                                              |
| Where      | Production (`https://<APP_HOST>`). Staging for anything that writes a lot of data.                                                                              |
| Accounts   | Test accounts on production, created by the lead: `bash-1` … `bash-8` plus `bash-outsider`. Passwords are handed out in person, never written here or in a bug. |
| Before     | Pull nothing, install nothing: the browser and two profiles (or a normal and a private window).                                                                 |
| Bugs go to | The tracker, type `BUG`, label `bug-bash`, with the template below.                                                                                             |
| After      | Triage at the end of the session; the release check is UL-436.                                                                                                  |

`bash-outsider` is a member of no workspace. Each zone owner also uses it as "the second user
without access".

## Priority rule

Taken from the "never cut" list of the roadmap research (§5). Propose the priority in the bug; the
triage confirms it.

| Priority   | When                                                                                                                                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **URGENT** | Breaks a step of the demo script, **or** shows anything to someone without access (a page, a message, a file, a search hit, an AI answer, a socket event), **or** loses, duplicates or reorders a message, **or** loses data. |
| **HIGH**   | Breaks an item of the brief, but there is a workaround (a reload, another route to the same result), or breaks it only on one browser or the mobile width.                                                                    |
| **MEDIUM** | Wrong or confusing behaviour that does not block an item of the brief: a wrong error text, a missing empty state, a layout glitch.                                                                                            |
| **LOW**    | Cosmetic: spacing, a typo, an icon.                                                                                                                                                                                           |

URGENT and HIGH must be fixed or explicitly deferred by the lead before the release (UL-436).

## Bug template

Copy into the ticket body. One bug per ticket.

```markdown
**Zone:** <number and name from the table below>
**Proposed priority:** URGENT | HIGH | MEDIUM | LOW — <one line: which rule>

**Steps**

1. Signed in as `<account name, no password>`
2. ...
3. ...

**Expected:** ...

**Actual:** ...

**Where:** <URL> · <browser and version> · <window width, e.g. 1440 or 375>
**When:** <date and time with time zone, to the minute> — for GlitchTip (`https://errors.<domain>`) and Loki
**Request id:** <`x-request-id` of the failing response from DevTools → Network, if any>
**Screenshot / video:** <attached>
```

The time and the request id let anyone find the server side of the bug: GlitchTip groups errors
by time, and Loki finds every log line of one request by its id
([prod-compose.md, Querying logs](prod-compose.md#querying-logs)).

## Edges every zone covers

Besides its own steps, every zone runs these once and notes which ones it did:

- **Mobile width:** DevTools device mode at 375 × 812, the zone's main flow end to end.
- **Two browsers:** the same flow with the second account in the other profile; changes must
  appear there without a reload where the product promises realtime.
- **Network drop:** DevTools → Network → Offline in the middle of an action, then back Online.
  Nothing may be lost or duplicated; a failed action must say so and offer a retry.
- **Empty states:** a new workspace, project or channel with nothing in it; a search with no
  hits.
- **No access:** as `bash-outsider` (or a member removed from the project or channel), open every
  URL the zone produced. Expect "not found" (`404`), never the content and never `403` for a
  resource the user must not know about (ADR-0002, rule P-4;
  [the access cases of UL-145](ul-145-access-test-cases.md) list who may do what).

## Zones

One participant per zone. A zone whose feature is not on `main` on the day of the session is
tested as far as it exists; the rest of the zone is skipped and noted, not filed as bugs. The
tickets in "arrives with" say which parts are still in progress today.

### 1. Accounts and access

- Register, verify the email, sign in, sign out; email sign-in link; GitHub sign-in; password
  reset.
- Enable 2FA, sign in with a code, use a recovery code.
- Settings → Devices: revoke another session; that browser is signed out at once.
- Five wrong passwords in a row: the sixth attempt answers "Too many login attempts" with a wait.
- Workspace roles: as `OWNER`, `ADMIN` and `MEMBER`, try every action of the UL-145 table;
  forbidden ones are hidden or refused.
- Remove a member: they lose the workspace, its channels and its tasks at once, including open
  tabs.

### 2. Workspaces, projects and channels

- Create a workspace, invite by link, accept as another account; reuse of the link is refused;
  revoke an invite.
- Create, edit and archive a project; project members.
- Public and private channels: create, rename, archive; invite into a private channel.
- No access: a private channel's URL as a non-member is "not found".

### 3. Messages

- Send, edit, delete (with the mark), formatting (emphasis, lists, links, code).
- Direct messages from the members list; group conversations.
- Two windows on the same channel: order and content identical on both sides.
- Offline send: fails fast with Retry; Retry sends it once. A send whose answer is lost is
  confirmed, not duplicated.
- Long history: scroll up through a long channel; no jumps, no duplicates (`long-history` on the
  stand, see demo-3 F1).
- Unread: counters in the sidebar grow live and clear when the channel is read, in every tab
  (UL-229, UL-230); the "New" divider and the jump to the first unread (UL-232, UL-233).
- Send rate limit (UL-417): more than 5 messages in 5 s answer `429 request.rate_limited`; the
  message stays in the feed as failed with Retry, and Retry a few seconds later sends it once
  (the client's "retry in N s" arrives with UL-419).
- Mentions (UL-253): `@` in the composer suggests people and `@here`; the mention is
  highlighted in the feed with the person's current name. No notification yet (zone 7).
- Pins (UL-248): pin and unpin, the **Pinned** panel; who may pin.
- Forwarding (UL-200): forward a message to another channel or a direct message. A message from
  a private channel cannot go to a public one (refused, `403`), and a channel the user cannot
  read is "not found".
- Arrives with: threads (UL-242), reactions (UL-246), presence and typing (UL-237, UL-240).

### 4. Files

- Arrives with phase 7: upload into a channel (UL-261), previews (UL-266, UL-268), download with
  an access check and a short link (UL-264), files in a task (UL-286).
- No access: a file link opened by `bash-outsider` or by a member removed from the channel, and
  an expired link, must not download.

### 5. Tasks and the board

- Create a task in the project and from a message; the plaque on the message; the card opens by
  its key; the link back to the source message; a source in a channel the reader cannot read
  shows "no access", not the text.
- Edit the title and description (UL-277); a stale edit from a second window is refused with a
  reload, not silently overwritten.
- Assignee (UL-278), priority and due date (UL-279), status (UL-280) from the card.
- History (UL-282): every change above appears with who, when, before and after; older changes
  load with **Show earlier changes**.
- Arrives with: the checklist (UL-281), the board with drag and drop and live updates (UL-293 to
  UL-299), board filters (UL-302, UL-303).
- No access: the task URL as a non-member of the project is "not found".

### 6. GitHub

- On `main`: the rules that read a task key from a branch or PR title (UL-324), covered by unit
  tests; nothing to click yet.
- Arrives with phase 10: installing the App on a project (UL-313), recording PR ↔ task links
  (UL-325), automatic moves to review and done (UL-326, UL-327), the PR message in the channel
  (UL-330, UL-331), private repository visibility (UL-315).
- The demo path: a PR with the task key in its title moves the task; merge moves it to done.

### 7. Notifications, search and standups

- Arrives with: notification centre and live badge (UL-341, UL-342), Telegram (UL-354 to
  UL-357), do-not-disturb and working hours (UL-351, UL-352), web push (UL-361), search with
  filters (UL-363, UL-364, UL-381), standups (UL-370 to UL-375), decisions (UL-377 to UL-380).
- No access: search never shows a hit from a channel the user cannot read; a standup of another
  project is "not found".

### 8. AI assistant

- Arrives with phase 13: questions with citations (UL-397, UL-401, UL-403), "not enough
  information" (UL-398), summaries (UL-405), the request limit (UL-385).
- No access: an answer never cites or paraphrases a channel the asker cannot read (UL-416);
  citations to a deleted message are not shown as live.

### Operations (the lead or a volunteer, optional)

- Grafana, dashboard **App by instance**: both api replicas up, open connections, 5xx share.
- Release by a button on staging first (README "Releases").

## Before the session (lead)

- [ ] Test accounts `bash-1` … `bash-8` and `bash-outsider` on production, passwords handed out
      in person.
- [ ] A workspace per zone owner, or one shared workspace with a project per zone.
- [ ] Zones assigned to people and the time announced in the team chat.
- [ ] The label `bug-bash` exists in the tracker.
