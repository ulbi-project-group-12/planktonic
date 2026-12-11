# GitHub delivery fixtures

Shared bodies of GitHub webhook deliveries (UL-320) for the handler tests of phase 10 and the
e2e scenarios. One file per delivery, `<name>.json`, holds the body; `index.json` holds the headers
GitHub sends with it (`x-github-event`, `x-github-delivery`). The signature is not stored: it is
computed from the file's exact bytes with the local secret (`send.ts`), so editing a body never
leaves a stale one behind.

| Fixture                         | Event                 | Action             |
| ------------------------------- | --------------------- | ------------------ |
| `pull-request-opened`           | `pull_request`        | `opened`           |
| `pull-request-edited`           | `pull_request`        | `edited`           |
| `pull-request-ready-for-review` | `pull_request`        | `ready_for_review` |
| `pull-request-review-requested` | `pull_request`        | `review_requested` |
| `pull-request-closed-merged`    | `pull_request`        | `closed`, merged   |
| `pull-request-closed-unmerged`  | `pull_request`        | `closed`, unmerged |
| `pull-request-review-submitted` | `pull_request_review` | `submitted`        |
| `check-suite-completed`         | `check_suite`         | `completed`        |

## Where they come from

The bodies are GitHub's published example deliveries for api.github.com, as collected in
[`@octokit/webhooks-examples`](https://github.com/octokit/webhooks) 7.6.1 (MIT): public sample
repositories and the `Codertocat` sample account, nothing private. Changes made here:

- every e-mail address is replaced by `octocat@example.com`;
- `pull-request-edited` is `pull-request-opened` with `action: "edited"`, a `changes.title.from`
  and a changed title (the collection has no `edited` example);
- `pull-request-closed-merged` is `pull-request-closed-unmerged` with `merged: true`,
  `merged_at`, `merge_commit_sha` and `merged_by` set (the collection has no merged example);
- `check-suite-completed` got the `installation` of `pull-request-opened`: an App delivery always
  carries the installation.

Each fixture has a fixed, unique delivery GUID. Sending the same fixture twice is a redelivery,
as GitHub's "Redeliver" does; `--new-delivery` sends it as a new delivery.

A fixture captured from your own test App (README "GitHub App for development"): copy the
payload from the App's **Advanced → Recent Deliveries** page into `<name>.json`, add its headers
to `index.json`, and check it for e-mail addresses, tokens and private repository names before
committing; `test/github-fixtures.e2e-spec.ts` checks the first two and fails on a private
repository.

## Send one to the local api

```bash
pnpm --filter @app/api webhook:send --list
pnpm --filter @app/api webhook:send pull-request-opened
pnpm --filter @app/api webhook:send pull-request-opened --new-delivery
```

`send.ts` reads `GITHUB_APP_WEBHOOK_SECRET` from the repo-root `.env`, signs the body with
HMAC-SHA256 over the file's bytes (`X-Hub-Signature-256`), and posts it to
`http://127.0.0.1:$API_PORT/api/github/webhooks` (`--url` for another address). Tests import its
`signedDelivery(name, secret)`.
