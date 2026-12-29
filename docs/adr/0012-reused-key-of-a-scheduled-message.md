# ADR-0012: A repeated key that went out as a scheduled message

- **Status:** Accepted
- **Date:** 2026-12-28
- **Participants:** UL-1051 implementation (draft); accepted by the lead on 2026-12-29
- **Ticket:** UL-1051
- **Related:** adds one exception to [ADR-0001](0001-realtime-protocol.md) §2: the rule that a repeat is always answered with `201`, also with another `body`. The rest of §2 stays as it is.

## Context

By ADR-0001 a `POST` with a known `clientMsgId` returns the stored message, whatever the new `body`
says. That holds while one key means one text.

A scheduled message uses its key for the message it becomes. If the answer to the scheduling is lost,
the web app may send the same message as an ordinary one under that key, so that it cannot go out
twice (UL-1039). Meanwhile the scheduled text can be edited in another tab and sent. The ordinary send
then got `201` with the other text, and its own text was lost without a word.

## Decision

1. **A repeat with a text that was never sent gets `409 message.client_msg_id_reused`.** This applies
   only when the key went out as a scheduled message, the text it went out with differs from the
   repeated one, and the message does not have the repeated text now. A sent scheduled message never
   changes, so the answer stays the same after the message is edited or deleted in the channel.
2. **A text that is in the channel is not refused.** If the message was edited to the repeated text,
   the answer is `201`: "not sent" would be wrong, and would lead to a second message.
3. **Every other repeat is answered as before**, with `201` and the stored message.
4. **The other order.** A scheduled message whose key a top-level message of the same channel has
   already is settled when the second of the two is stored: sent if the ordinary message went out
   with the same text, otherwise failed with `scheduled_message.already_sent`. If the scheduled
   message is the second one and the ordinary message has been edited or deleted by then, the text
   it went out with is not known any more, and the scheduled message counts as sent: a client shares
   the key only for the very same text. A forward under that key is never the same text. The failed
   one keeps its text and gets a new key when it is moved or sent. A message of another channel or a
   thread reply under that key settles nothing: the scheduled message waits for its time and then
   fails with `message.client_msg_id_reused`.

## Consequences

- A client that schedules messages must handle this `409` and give the text back to its author. The
  web app does. The mobile apps do not schedule messages and never get it.
- A repeat of a known key with another text costs one more read, by the unique index on
  `scheduled_messages (author_id, client_msg_id)`. A first send does not.
- A scheduled message that counts as sent because its message had been edited or deleted is not
  compared with anything. A client that reuses a key for another text would lose that text here
  without a word, and point 1 then takes the scheduled text for the one that went out.
- `messages` keeps no history. A scheduled message that was stored unsettled before this rule, and
  whose ordinary message was edited since, cannot always be compared. One whose text may have been
  changed keeps it and fails with the reason.

## Rejected options

- **`409` for any repeat with another text.** Ordinary clients rely on `201` for every attempt, also
  after the message was edited.
- **A new key for the ordinary send.** Both could then go out, which is what UL-1039 prevents.
- **A column with the original text.** Comparing the texts while both are still original needs no
  migration.

## Deferred / open questions

None.
