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
3. **`GET /:code` is public, as the brief shows it, and it masks the guest contact**
   (`a***@example.com`). Whoever holds the code may see the booking, but not who the guest is.
4. **The code is a secret that belongs to the guest.** It is not in the POST response (the brief),
   and also not in the delivery timeline and not in any line of the server's log: the request log
   prints `GET /a2b34` as `/[code]`.
5. **One guest contact is one device.** `ana@example.com` is one inbox.
6. **The server never gives up.** The brief says to keep trying until it is acknowledged. After 10
   attempts a delivery is flagged `stuck`, logged and counted in `/metrics`, and the retries go on.
7. **`POST /bookings` is idempotent per `reservationId`.** The same reservation again gives `200`
   and the same booking, not a second code. The guest is compared ignoring case and outer spaces.
   The same reservation with another guest gives `409`.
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
    is an address for the simulated channel, not checked as an email or a phone number. A
    `reservationId` is 1 to 64 characters of `A-Z a-z 0-9 _ -`.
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

The requirement change left these open, so I chose:

1. **A `channel` that is not `"sms"` or `"email"` is refused with `400`,** also `null`. Before
   change 1 a `channel` key in the body of `POST /bookings` was ignored like every unknown key, so
   a client that sent one by accident now gets an error. I chose the error: a guest whose channel
   was misspelled should not get a booking that silently has no channel. A body without the key
   means what it always meant.
