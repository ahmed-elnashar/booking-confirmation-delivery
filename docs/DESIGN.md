# Design

The wire format is in [PROTOCOL.md](PROTOCOL.md). Decisions 1 to 9 are the core, 10 to 15 came with
the extras rounds after `v1.0`, 16 with the last review, and 17 with change 1 (SMS or email, and a
contact change before the ack).

## The two processes

```mermaid
sequenceDiagram
    participant C as Booking system
    participant S as Server :3000
    participant F as Store (memory + JSON file)
    participant D as Guest device (guest-sim :4000)

    C->>S: POST /bookings { reservationId, guest, channel? }
    S->>F: createBooking(booking, delivery) in one write
    S-->>C: 202, no code in the body
    loop every TICK_MS, until acked
        S->>F: sweep: IN_FLIGHT with a lease that is over -> PENDING, with a backoff
        S->>F: claimDue: PENDING -> IN_FLIGHT, lease
        S->>D: signed POST /devices/:guest/inbox { messageId, confirmationCode, ackToken, ... }
        D-->>S: 2xx (only "the network carried it")
    end
    D->>S: POST /acks { messageId, ackToken }
    S->>F: PENDING or IN_FLIGHT -> DELIVERED
    D->>S: GET /a2b34 (the guest, who has the code)
    S-->>D: 200 booking details
```

## Delivery states

```mermaid
stateDiagram-v2
    [*] --> PENDING: booking created
    PENDING --> IN_FLIGHT: claimed by a tick, attempts + 1
    IN_FLIGHT --> PENDING: send failed, or no ack before the lease ends
    IN_FLIGHT --> DELIVERED: ack
    PENDING --> DELIVERED: late ack
    PENDING --> PENDING: contact changed, due now
    IN_FLIGHT --> PENDING: contact changed, due now, the open send is not stopped
    DELIVERED --> [*]
```

## The decisions, and why

**1. The store enforces uniqueness, not the route.**
`createBooking` checks "code is free" and "reservation is new" and inserts, all inside one
serialized write. With async I/O, "look it up, then insert" in the route is a race: two requests
can both see "free". The route only retries with a new code when the store says `code_taken`.

**2. The booking and its delivery job are one write.**
There is no moment where a booking exists without a delivery job. A crash of the process right
after the POST cannot lose a confirmation. (A power cut can lose the last write of the file store:
the folder is not synced after the rename. See [NOT-BUILT.md](NOT-BUILT.md).)

**3. A 2xx from the device is not the ack.**
A 2xx only says the network carried the message. The device acks with a separate call that carries
a token only the server can make. Only that call marks the delivery `DELIVERED`.

**4. "Never twice" is done at the receiver, and it has two limits.**
Over a network that loses messages, the server cannot send exactly once: if the ack is lost, it
cannot know the device has the message, and it must send again. So the server sends at least once,
always with the same `messageId`, and the device drops a `messageId` it already has (and acks it
again). A device shows each confirmation once, as long as it remembers the ids it has seen. That
is the first limit: the simulator keeps them in memory only. The server does its part too: it
stops at the first ack that counts, one reservation gets one delivery, and a retry to the same
contact starts only after the lease of the send before it has ended. That lease is counted from the
claim, and the send goes out a moment later. So if the store is ever slower than the gap between
the two timeouts, a retry can start while a slow send is still open. That is one more copy on the
wire, and the device drops it.

The second limit came with change 1, and no server can remove it. A device can only drop a repeat
of a message it has itself. If a guest changes the contact after the old contact has already shown
the code (its ack was lost or late), the new contact gets the code too, and the guest sees it on
both. Decision 17 has the detail.

**5. Retries: lease, backoff, never give up.**
A claimed delivery has a lease (`ACK_TIMEOUT_MS`). If no ack comes before it ends, the next tick
puts it back to `PENDING` with a random wait between 0 and a limit that doubles with every attempt
up to a cap ("full jitter"). There is no last attempt. After `ALERT_AFTER_ATTEMPTS` the delivery is
flagged `stuck`, logged once and counted in `/metrics`, so a person can step in. The ack clears the
flag. The price of "never give up": a contact that is dead forever is retried forever, at most once
per cap. There is no maximum age and no dead-letter list yet.

**6. Every state change is a compare-and-set.**
The dispatcher, the ack route and the "device is online" route can all touch the same delivery.
Each write is one step inside the store and decides on the state it finds there. Most say which
state they expect, and the store changes nothing if that is no longer true. The write after a send
always adds the attempt to the history, but it reschedules only if the delivery is still that same
open send. So a slow send that fails late cannot undo an ack that already arrived.

**7. A restart needs no special code.**
All state is in the store. A delivery that was `IN_FLIGHT` when the process died still has its
lease in the file; the first tick after the restart sees the lease is over and retries.

**8. The file store: one mutex, copy, save, swap.**
Every store call runs through one promise chain, so calls never overlap. A write works on a copy
of the state, saves it to a temp file, renames it over the real file, and only then makes the copy
the live state. A failed save changes nothing, and a crash never leaves half a file.

**9. The code is treated as a secret.**
It is never in the POST response, never in the delivery timeline, and never in a log line (the
request log prints `GET /a2b34` as `/[code]`). `GET /:code` masks the guest contact.

**10. A person can push a delivery, but cannot make a second one.**
`POST /ops/deliveries/:messageId/resend` only makes a `PENDING` delivery due now, with the same
compare-and-set as everything else. Same `messageId`, same code, `attempts` and the `stuck` flag
untouched. So a manual resend is one more retry, and the device drops it if it already has the
message. Calling it ten times is safe. The list next to it shows no code and a masked guest.

**11. The lookup limit counts wrong guesses, not requests.**
There are 60 million codes and `GET /:code` is public. An address that asks for 10 unknown codes in
a minute gets `429` on every lookup until the minute ends, also for a right code, or the scan would
just go on. A lookup that finds a booking never counts, so a right code is never held against
anyone. (A guest can still get `429` while their address is blocked by someone else's guesses, for
example on a shared Wi-Fi: see [NOT-BUILT.md](NOT-BUILT.md).) A badly formed code does not count
either: it can never hit, and a browser's `/favicon.ico` request looks like one.

**12. The books can be checked.**
`npm run reconcile` reads the store file and checks what must always be true: one delivery per
booking, unique codes, same code, guest and channel on both, a `DELIVERED` delivery has a time and
no lease. `npm run chaos` ends with that check plus the devices' side: every delivered message is
on its guest's device exactly once. After a contact change a copy on an old contact's device is
expected: it is counted (`onOldContact`) and not reported, as long as it shows the same code. A
problem line names a device by its masked contact, never in full.

**13. "I am online" also reaches a send that is open.**
When a device says it is online, its waiting deliveries become due at once. A delivery whose send
is open at that moment (the request is failing, or it was accepted and the ack is not here) cannot
be touched: the send owns it. So the call only leaves a mark on it. If that send then fails or
gets no ack, the retry goes out at once and the mark is gone. One early retry per call, then the
normal backoff again, so a device that keeps failing cannot turn this into a tight loop.

**14. The store is an interface, and Postgres proves it.**
Everything talks to `Store`: nine methods and `close`, each one atomic (the ninth, `changeContact`,
came with change 1, with ten more contract cases that run on each store). The file store keeps that promise with
one in-process queue and a whole-file rewrite, which is honest for "no database" and wrong for more
than one process. `PgStore` keeps the same promise with the database: unique constraints for "one
booking per code" and "one per reservation", booking and delivery in one transaction, the claim as
one `UPDATE ... FOR UPDATE SKIP LOCKED`, and the compare-and-set under a row lock. No route and no
line of the dispatcher changed to add it, and the same contract tests run against all three stores.
With it, two server processes share one database and a delivery is never claimed by both (QA
scenario S15). The `pg` package is an optional dependency and is loaded only with `STORE=pg`.

One choice here is weak, and I know it: inside one process `PgStore` still runs one call at a time.
I kept the queue so that all three stores pass the same contract tests unchanged: a call that
starts later sees a call that started earlier, even when the caller did not wait for it. I expect
correctness to hold without it, because the row locks and the constraints carry it, but I did not
test that. The cost is one query at a time per process, so one slow query holds up the dispatcher
and every route. With a real pool, removing that queue is the first change I would make.

**15. The console adds no second source of truth.**
The page reads what already exists: counts from `/metrics`, deliveries from the ops routes. The
live log is the server's own log, teed into a ring buffer of 200 events, without the read-only
calls that the page itself makes every second (`/metrics`, `/health`, `/console`, `GET /ops/*`):
they would push everything else out. An event is built from a log record by copying a fixed list
of fields by name, and its URL goes through the same redaction as the request log. So the stream
cannot carry more than the log does, and a field that some later log line adds (a code, a contact)
is dropped, not shown. The message text of a line is copied as it is, so the list protects fields,
not free text: a log line must never put a code or a contact into its message. The page reads the stream with `fetch`
and not with `EventSource`, because `EventSource` cannot send a header and a token in the URL
would be logged.

**16. The server does not start with secrets everyone knows.**
The repo is public, so a default secret is no secret. With a default `ACK_SECRET`, anyone who knows
a reservation id could read the message id from the public timeline, make the ack token, and mark
the delivery `DELIVERED` with no send at all. The last review found this and I ran it against a
real server before believing it. So the server and the simulator exit at start unless
`WEBHOOK_SECRET`, `ACK_SECRET` and `OPS_TOKEN` are set. `DEV_SECRETS=1` is the one explicit switch
that allows the known demo values, for a run on your own machine. The tests, the demo, the chaos
run and Docker make random secrets of their own.

**17. A contact change is one write, and every ack says which send it is for.**
Change 1: a guest gets the code by SMS or by email, and may change the contact before the ack. A
contact is an address plus an optional channel. A booking without a channel is what it was before.

- `PUT /bookings/:reservationId/contact` makes one store call, `changeContact`. Inside that one
  write the store decides: the same contact (nothing is written), already delivered (`409`), or a
  change. The route reads nothing before or after it, so an ack or another change that lands in
  between cannot be missed. A change gives the booking and its delivery the new contact together,
  makes the delivery `PENDING` and due now, and clears the lease and the `stuck` flag.
- It stays one delivery with one `messageId` and one code. That makes a change back to an earlier
  contact safe: that device already has the message and drops the repeat.
- `attempts` never starts again, because three guards compare it (the write after a send, the
  sweep, the "online" mark). The delivery keeps its value at the change as `sendsToOldContacts`.
  Backoff and the `stuck` rule count from there, so the new contact starts with a short wait and a
  fresh count.
- The ack token carries the number of its send (`attempt.hmac`). An ack for a send at or below
  `sendsToOldContacts` is answered `204` and does not complete the delivery. That check runs inside
  the same compare-and-set as the write. So an ack and a change at the same moment end in exactly
  one of two results: the ack first (delivered, the change is refused with `409`), or the change
  first (the ack is ignored). The rule is about the send, not about who answers: after A, B, A an
  ack for the first send to A is still ignored.
- An ignored ack is counted in `ignoredAcks` and logged, so the person on call can see that an
  earlier contact got the code. The count stops at 100. After that the ack is still answered and
  logged, but nothing is written, so a contact that repeats its ack cannot make the store write
  without end.
  The count runs only while the delivery is open. An ack for an old send that lands after the
  delivery is complete gets one log line and no write.
- A token in the format from before change 1 is read as send 0. So a message that is on the wire
  during a deploy still completes, unless its contact changes in that time.

Two limits, said plainly:

1. **One send that was already started can still reach the old contact.** It cannot be called back.
   It ends within `SEND_TIMEOUT_MS` of its own start, its result goes into the history, and its ack
   does not count. Once the change is saved, the server starts no new send to the old contact.
2. **A guest whose old contact had already shown the code sees it on both contacts.** The server
   cannot know: the ack that would have told it was lost or late. QA scenario C06 shows the case
   and C15 counts it.

## What this does not handle

- With the default file store: one server process only, and every store write saves the whole file.
- With both stores: each tick reads every delivery to find the leases that are over, and so does
  `/metrics`.
- With Postgres: inside one process the store runs one call at a time (decision 14).
- Deliveries are never deleted. There is no maximum age and no dead-letter list.
- A tick can start up to `CLAIM_BATCH` sends, and nothing caps how many sends are open at once.
- The lookup limit is per IP and in memory. At 10,000 addresses it drops the oldest ones, blocked
  ones included.
- A booking made while the server is shutting down is saved, and sent at the next start.
- One webhook secret is shared by every device and both directions.
- A contact change does not cancel a send that is already open to the old contact, and it cannot
  take back a code that the old contact has already shown (decision 17).
- `PUT /bookings/:reservationId/contact` has no access check, like `POST /bookings`.

[NOT-BUILT.md](NOT-BUILT.md) lists most of these with what I would do about each.
