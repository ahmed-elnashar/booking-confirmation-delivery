# Assumptions

The full list, with the reason for each. The README has the short version.

The brief says no database. The default uses none; Postgres is an optional extra behind `STORE=pg`
to show the production path.

The brief left these open, so I chose:

1. **The channel is a signed webhook to the guest's device, and the ack is a separate call back.**
   The server POSTs the confirmation to the device. A `200` from the device only means the network
   carried it. The device then calls `POST /acks` with a token from the message. Only that call
   counts as "delivered".
2. **"A guest should never receive the same confirmation twice" means: the guest sees it once.**
   Over an unreliable network the server cannot send exactly once. If an ack is lost, the server
   cannot know the device has the message, so it has to send again. What I guarantee is: the server
   retries until it gets an ack, every retry has the same `messageId`, and the device drops a
   message whose id it already has (and acks it again). So the guest sees one confirmation, even
   when the network carried it five times. This needs the device to remember the ids it has seen.
   The simulator keeps them in memory only: if it restarts while the server is still retrying, the
   guest sees that confirmation a second time. A real device app would keep them on disk.
   Since change 1 there is one more case where the guest sees it twice, on two contacts: see
   point 4 of the change 1 list below.
3. **`GET /:code` is public, as the brief shows it, and it masks the guest contact**
   (`a***@example.com`). Whoever holds the code may see the booking, but not who the guest is.
4. **The code is a secret that belongs to the guest.** It is not in the POST response (the brief),
   and also not in the delivery timeline and not in any line of the server's log: the request log
   prints `GET /a2b34` as `/[code]`.
5. **One guest contact is one device.** `ana@example.com` is one inbox, and so is `+201001234567`.
6. **The server never gives up.** The brief says to keep trying until it is acknowledged. After 10
   attempts a delivery is flagged `stuck`, logged and counted in `/metrics`, and the retries go on.
7. **`POST /bookings` is idempotent per `reservationId`.** The same reservation again gives `200`
   and the same booking, not a second code. The guest is compared ignoring case and outer spaces.
   The same reservation with another guest gives `409`. Since change 1 the repeat is compared with
   the contact the booking has now, and a repeat never changes the contact.
8. **Codes are lowercase `a-z0-9`,** like `a2b34` in the brief. `GET /A2B34` works too. Codes do not
   expire.
9. **"No database" is an in-memory store with a JSON file, and every store call is async.** A write
   works on a copy, saves the file (temp file, then rename), and only then becomes visible. So a
   failed save changes nothing and a crash of the process never leaves half a file.
10. **One server process.** The file store has no locking between processes.
11. **Errors are JSON with a stable `error` name and the real HTTP status** (`400`, `401`, `404`,
    `409`, `413`, `415`, `429`, `503`). The booking API adds a `message` for a person to read. A new
    booking is `202`, a repeat of it `200`, an ack `204`.
12. **A phone that is off answers `503` before anything else,** also before the signature check.
    This simulates a device that cannot be reached. It is not an auth decision.
13. **The ops routes need the ops token, and the server does not start without one.** `/health`
    and `/metrics` are open: they hold counts only, no code and no guest.
14. **A manual resend is the same message again,** with the same `messageId`. It never makes a
    second confirmation, so the device drops it if it already has it.
15. **Demo timings are short on purpose.** The backoff cap is 30 seconds by default
    (`BACKOFF_CAP_MS`). The QA scenarios set it to 2 seconds and the browser walk to 5, so that a
    retry story takes seconds. Two scenarios (S12 and S14) set it to 10 minutes on purpose, to show
    a delivery that waits behind a long backoff. All of these are demo values. In production the
    ack timeout and the backoff cap would be minutes, and a `stuck` delivery would raise an alert
    to a person instead of only a log line and a count in `/metrics`. They are env variables.
16. **"No database" is kept as the default, and Postgres is an extra behind a switch.** Nothing in
    the brief's flow needs it: `npm start`, `npm test`, the demo and `docker compose up` all run on
    the file store with no database installed, and also with the `pg` package removed (the
    default CI job does that). `STORE=pg` swaps the store behind the same interface. I built it to
    show the production answer running, not to replace the answer the brief asked for.
17. **The console only shows what the ops routes give, and the device switch is a demo control.**
    The page itself is open and holds no data. Every call it makes needs the ops token. The token is
    kept in a variable, not in browser storage or the URL, so it is gone on reload. "Device offline"
    and "Device online" exist only because the device is simulated: the server passes them on to
    the simulator. A real phone has no such switch.
18. **A booking is a `reservationId` and a guest contact, as in the brief's example.** Any other
    field in the body is ignored without an error. The guest is any text of 1 to 254 characters: it
    is an address for the simulated channel, not checked as an email or a phone number. That is
    the body without a `channel`. With a `channel` the address is checked for it (change 1 below).
    A `reservationId` is 1 to 64 characters of `A-Z a-z 0-9 _ -`.
19. **`GET /:code` answers as soon as the booking exists,** also before the confirmation is
    delivered. The answer says how far the delivery is.
20. **The delivery timeline is public, like the lookup.** `GET /bookings/:reservationId/delivery`
    has no access check. It shows no code and no guest, only the state and the attempts.
21. **The server refuses to start with secrets everyone knows.** The repo is public, so a default
    secret is no secret: with a default `ACK_SECRET`, anyone who knows a reservation id could read
    the message id from the public timeline and send a valid ack, and the guest would never get the
    code. So the three secrets must be set, and the known demo values work only with an explicit
    `DEV_SECRETS=1`.

## Change 1: SMS or email, and a contact change

The requirement: "Guests can now receive the code by SMS or by email. If a guest changes their
contact before they acknowledge, the code must go to the new contact only, and the guest must still
never receive the same confirmation twice."

It left these open, so I chose:

1. **A contact is an address plus a channel, `sms` or `email`, and a booking has one contact at a
   time.** "By SMS or by email" is read as one channel per booking, picked by the caller, not both
   at once. A phone number must be in international form: a `+` and 7 to 15 digits, after spaces,
   dashes, dots and brackets are removed. An email must look like `a@b.c` and is lowercased.
2. **The old body still works and means what it meant.** `{ reservationId, guest }` without a
   `channel` gives the same booking, the same stored record and the same answers as `v1.3`. A
   store file or a database made by `v1.3` starts with no migration step.
3. **"To the new contact only" means: once the change is saved, the server starts no send to the
   old contact.** One send that was already started at that moment can still arrive there. It
   cannot be called back. It ends within `SEND_TIMEOUT_MS` of its own start.
4. **"Never twice" has one case I cannot close.** If the old contact had already shown the code
   and its ack was lost or late, the server does not know it, and the new contact gets the code
   too. The guest sees it on both. No design on the server side can stop this: the only thing that
   would tell the server is the ack that did not arrive. What I do instead: the message id is the
   same for every contact, so each device shows it at most once; the server stops at the first ack
   that counts; and the case can be seen and counted (the books check counts copies on an old
   contact, and QA scenario C15 counts the guests).
5. **An ack for a send made before the last change does not count.** It can come from a stranger's
   phone (the old number was a typo) or from the guest's other phone. The server cannot tell these
   apart, and the guest asked for the new contact. So it is answered `204`, counted
   (`ignoredAcks`, up to 100) and logged, and the delivery goes on to the new contact.
6. **After the ack, a change to another contact is refused with `409`.** The code is delivered, and
   sending it again would be "twice". A change to the contact the booking already has is `200` with
   `changed: false`.
7. **A change starts the wait and the `stuck` count again, but not the attempt numbers.** The new
   contact has not failed yet, so its first send goes out at once and its backoff starts short.
   `attempts` goes on, because it is the number of each send.
8. **The contact change is a call of the booking system, with no access check,** like
   `POST /bookings`. Whoever can call it can point a code that is not acknowledged yet at another
   contact. In production both calls need a service key. See [NOT-BUILT.md](NOT-BUILT.md).
9. **"Acknowledge" is still the simulated inbox calling back.** Both channels end in a simulated
   inbox that calls `POST /acks`. Real SMS and real email have no such call. What I would expect
   with a real provider, not checked against any provider's documents: for SMS the carrier's
   delivery receipt, which means "the handset got it" and is not always sent; for email no receipt
   at all, so the honest ack is the guest opening a link that carries the token. And a real phone
   does not drop a repeat by its message id: that would have to happen at the provider.
10. **A `channel` that is not `"sms"` or `"email"` is refused with `400`,** also `null`. Before
    change 1 a `channel` key in the body of `POST /bookings` was ignored like every unknown key, so
    a client that sent one by accident now gets an error. I chose the error: a guest whose channel
    was misspelled should not get a booking that silently has no channel. A body without the key
    means what it always meant.
11. **The old contacts are not kept.** The delivery knows how many sends were made before the last
    change, not where they went.
