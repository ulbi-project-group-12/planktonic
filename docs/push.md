# Push notifications (UL-496, UL-497)

The native apps register their APNs / FCM token with `POST /api/me/push-devices` (UL-496). The
**worker** process sends the notifications straight to Apple and Google (UL-497). There is no push
proxy: there is one server and our own apps, so the self-hosting reason Mattermost and Zulip have
for one doesn't apply.

## Flow

1. `MessagesService.create` saves a message, publishes it over the socket and enqueues
   `push.message` (job id `message-<id>`, 5 s delay, `PUSH_DELAY_MS`). An enqueue error is logged
   and never fails the send.
2. `PushMessageProcessor` (worker) loads the message. It skips a message that has been deleted or
   is in an archived channel, then picks the recipients:
   - DM and group conversations: every other member with an active account;
   - a recipient without a device to push to is left out here and not counted;
   - channels: nobody. A mention there is a notification of its own ([notifications.md](notifications.md)).
3. `shouldPush` decides for each recipient (UL-724), on what the database says at that moment. In this
   order, nothing goes to: somebody who cannot read the channel any more, the author, an archived
   channel, the level `NONE`, the level `MENTIONS` without a mention or `@here`, somebody in quiet time
   ("do not disturb" or outside working hours, in their own zone), somebody who has read the message.
   Quiet time drops the push; it does not come later.
4. A recipient who is offline gets the push now. One who is online, by the presence keys of the api,
   gets a job of their own, `push-late-<userId>-<messageId>`, 90 s later (`PUSH_ONLINE_DELAY_MS`). It is
   in a queue of its own, `push.late`: a worker from before UL-724 would push it to every member. It
   asks step 3 again and sends if the message is still unread. Reading the channel therefore removes no
   job: the job finds the message read. Presence does not tell a browser from a phone. When it cannot
   be read, everybody counts as offline.
5. `PushSender` sends to every device whose session is still live (not revoked, not expired) and
   deletes the tokens the push service called dead.
6. Once a device accepted a push, `PushMarks` notes the time in Redis: the hash `push:pushed:<userId>`,
   field `<channelId>`, kept for 7 days after the last push. UL-725 will use it to take a notification
   back. It is best effort.

A push is sent once or not at all. A job has one attempt and is not run again when its worker is lost
(`maxStalledCount: 0`), because a second run would push again to the devices that already got it. So a
worker that is killed, or Redis being away, can cost a push, never double it. After an outage a push
older than 10 minutes is dropped; the 90 s of an online recipient do not count.

`push_decisions_total{decision,reason}` counts the decisions: `send` (`offline`, `still_unread`), `delay`
(`online`) and `skip` (`no_access`, `author`, `archived`, `level`, `quiet`, `read`).

A device disappears with its session: the `push_devices_drop_on_session_revoke` trigger (UL-496)
deletes it on sign-out and on any revoke.

A token moves to whoever signs in on the phone next, and never back: a registration that arrives late
from an older sign-in gets `403` and changes nothing while the newer session that holds the token is
live (`mayTakePushAddress`, UL-1090).

## Dead tokens

| Service | Deleted on                                 | Kept on                                                                                                                           |
| ------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| APNs    | `410 Unregistered`                         | everything else, including `400 BadDeviceToken` (also caused by a wrong `APNS_ENVIRONMENT`, which must not wipe every iOS device) |
| FCM     | `404 UNREGISTERED`, `400 INVALID_ARGUMENT` | everything else (`THIRD_PARTY_AUTH_ERROR`, `SENDER_ID_MISMATCH`, quota, 5xx)                                                      |

`INVALID_ARGUMENT` counts as "dead token" only because our payload is fixed and the body is cut to
200 characters, as the Firebase token-management guide requires.

## Server variables (worker)

No keys live in git. Each platform needs all of its variables or none. A partial set stops the
process at startup, and no set at all turns that platform's push off.

| Variable           | What                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `APNS_KEY_ID`      | Key ID of the APNs auth key (`.p8`), 10 characters                                                                            |
| `APNS_TEAM_ID`     | Apple Developer Team ID, 10 characters                                                                                        |
| `APNS_BUNDLE_ID`   | The iOS app's bundle id (sent as `apns-topic`)                                                                                |
| `APNS_PRIVATE_KEY` | Contents of the `.p8` file (PEM). One line with literal `\n` also works                                                       |
| `APNS_ENVIRONMENT` | `production` (App Store, TestFlight) or `sandbox` (Xcode builds). Unset: production under `NODE_ENV=production`, else sandbox |
| `FCM_PROJECT_ID`   | Firebase project id (`project_id` of the service-account JSON)                                                                |
| `FCM_CLIENT_EMAIL` | Service account `client_email`; the account needs the "Firebase Cloud Messaging API Admin" role                               |
| `FCM_PRIVATE_KEY`  | Service account `private_key` (PEM, `\n` allowed)                                                                             |

The clients use Node built-ins only (`node:http2`, `node:crypto`, `fetch`), so there are no new
dependencies. APNs uses token-based auth with one long-lived HTTP/2 connection, and the provider
token is re-signed every 45 minutes. FCM uses HTTP v1 with an OAuth token from a signed
service-account assertion, cached until 5 minutes before it expires.

## Web push (UL-361, UL-810)

A browser's subscription (`push_subscriptions`) belongs to the session that last sent it, like a
native device:

- `PUT /api/push/subscriptions` stores it for the caller's session. The web client sends it on every
  load, after every sign-in and when an open tab's token moves to another session, so a browser that still has its permission and subscription is bound
  to the new session without a click. The endpoint is unique: another user's sign-in moves the row.
  A late save from an older sign-in leaves it with the newer live one and still answers `204`
  (UL-1090).
- A revoke deletes the row (the `push_subscriptions_drop_on_session_revoke` trigger), whichever path
  ended the session. An expired session fires no trigger; `PushSubscriptionsRepository.listForUser`
  skips it, and the user's next save deletes the row.
- On sign-out the web client sends the logout without waiting for push. Next to it, it asks the
  api to delete the endpoint this tab sent last (`POST /api/push/unsubscribe`): that covers a logout
  that fails and a row still bound to another session of the same person. The browser's own
  subscription is dropped last, once the logout is answered or 2 s after it was sent, and only while
  nobody has signed in in this browser again, in any tab. The push service is not asked earlier,
  because a page can stop at that call (`forgetPushSubscription`, UL-1078).
- Every sender reads `listForUser` when it sends, not when it queues. A message the push service has
  already accepted cannot be recalled; its TTL bounds it (10 minutes for the test notification).

Rows saved before UL-810 have no session. They are still sent to until any web session of the user
that existed when the row was saved ends; then the row may be the signed-out browser's, so it is
skipped until that browser opens the app and binds it. The clean-up of old sessions leaves the ended
sessions of such a user, since they are what tells (UL-910). Such a row has no last day: a session in use
is extended by every refresh (UL-874), and a tab that stays open refreshes without sending its
subscription again.

The worker's hourly `auth.expired-links-sweep` deletes a row without a session 180 days after its
browser last sent it (`KEEP_UNBOUND_SUBSCRIPTION_MS`, UL-818), by age alone. This accepts one rare
loss: a tab kept open for all that time without a reload loses its row while it is still sent to,
and gets no web push until the app is next loaded there, which saves the subscription again. Once no
row without a session is left, the column can be made `NOT NULL`.
