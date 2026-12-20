# Booking Confirmation Delivery

Pentice code challenge. A booking comes in, the server makes a 5-character confirmation code, and
delivers it to the guest's device over a simulated channel. The device has to acknowledge it. If it
does not (phone off, bad connection, lost ack), the server keeps trying until it does, and the guest
still sees the confirmation only once.

## HOW TO RUN

You need Node 22 or newer. Nothing else: no database, no external service.

```bash
npm ci
npm test         # 341 tests, about 10 seconds (370 with a Postgres, see below)
npm run demo     # the whole story in one terminal, about 10 seconds
```

`npm run demo` starts everything in one process and shows: a guest whose phone is off, the retries,
the phone coming back, the delivery, the lookup by code, and a guest whose acks get lost.

To run the two processes yourself, use two terminals:

```bash
DEV_SECRETS=1 npm start              # server on http://localhost:3000, data in ./data/store.json
DEV_SECRETS=1 npm run start:guest    # simulated guest devices on http://localhost:4000
```

The server does not start without its three secrets: `WEBHOOK_SECRET`, `ACK_SECRET` and `OPS_TOKEN`.
`DEV_SECRETS=1` fills them with known demo values (the ops token is then `dev-ops-token`). That is
for a run on your own machine only. `npm test`, `npm run demo`, `npm run chaos` and Docker make
their own random secrets and need no flag.

Then the example from the brief:

```bash
# 1. Make a booking. The answer is 202 and has no code in it.
curl -i -X POST http://localhost:3000/bookings \
  -H 'content-type: application/json' \
  -d '{"reservationId":"R123","guest":"ana@example.com"}'

# 2. The guest's device got the code, out-of-band, and acked it.
curl http://localhost:4000/devices/ana%40example.com

# 3. Look up the booking. Replace a2b34 with the confirmationCode from step 2.
curl http://localhost:3000/a2b34

# 4. What the server did to deliver it: the attempts (the last 50), each with its result.
curl http://localhost:3000/bookings/R123/delivery
```

To see a retry, switch a phone off first, book, then switch it back on:

```bash
curl -X PUT http://localhost:4000/devices/bob%40example.com/mode \
  -H 'content-type: application/json' -d '{"mode":"offline"}'
curl -X POST http://localhost:3000/bookings \
  -H 'content-type: application/json' -d '{"reservationId":"R200","guest":"bob@example.com"}'
curl http://localhost:3000/bookings/R200/delivery     # attempts go up, status is not DELIVERED
curl -X PUT http://localhost:4000/devices/bob%40example.com/mode \
  -H 'content-type: application/json' -d '{"mode":"online"}'
curl http://localhost:3000/bookings/R200/delivery     # DELIVERED
```

The same can be done by clicking: open http://localhost:4000 for a small page that shows every
device, its inbox, and buttons for the modes (`online`, `offline`, `flaky`, `lose-ack`, `slow-ack`).

With Docker instead: `docker compose up --build`, same ports (on `127.0.0.1`). The first start makes
random secrets and keeps them in a volume. To print the ops token for the console:
`docker compose exec server sh -c 'grep OPS_TOKEN /secrets/env'`.

For a person on call there are two more routes. They need the ops token in a header (with
`DEV_SECRETS=1` it is `dev-ops-token`):

```bash
# What is not delivered yet (add ?stuck=true for only the stuck ones). No code, masked guest.
curl -H 'x-ops-token: dev-ops-token' http://localhost:3000/ops/deliveries

# Send one of them again now, without waiting for the backoff. Same message, safe to repeat.
curl -X POST -H 'x-ops-token: dev-ops-token' \
  http://localhost:3000/ops/deliveries/<messageId>/resend
```

And a live console for that person, one page with no build step:

```bash
open http://localhost:3000/console      # type the token once, it is kept in memory only
```

![The ops console](docs/console.png)

A 66 second walk through the console, recorded on `v1.2` and then cut and captioned
([demo.mp4](docs/demo/demo.mp4) is the same in full size):

![Demo: retries, a phone that never confirms, a stuck delivery, a manual resend](docs/demo/demo.gif)

It shows the flow as a diagram with live counts, every delivery with its timeline (attempts,
backoff, lease, ack, received against displayed), and a live log. It can create a booking, resend,
and switch a simulated device off and on. No confirmation code and no full guest contact reaches
the page.

Two more commands, for numbers and for the books:

```bash
npm run chaos        # 100 bookings on a healthy network, then 500 under chaos, with p50 and p95
npm run reconcile    # checks ./data/store.json: one delivery per booking, unique codes, no orphans
```

Other endpoints: `GET /health`, `GET /metrics` (counts, plus p50 and p95 of time to delivered and of
attempts per delivery). Every setting is an env variable with a default, see
[`src/config.ts`](src/config.ts). The defaults are short on purpose (an ack is awaited for 3 seconds,
the wait between retries is capped at 30 seconds) so a demo does not take minutes.

The checks I ran before every merge: `npm run typecheck`, `npm run lint`, `npm test`.

The default store is a JSON file, as the brief asks (no database). The same server also runs on
Postgres, as an opt-in extra. The `pg` package is an optional dependency and is loaded only with
`STORE=pg`: the default CI job deletes it after the install and still passes every check.

```bash
STORE=pg docker compose --profile pg up --build     # server, device simulator and Postgres 17

# or with your own Postgres
DEV_SECRETS=1 STORE=pg DATABASE_URL=postgres://postgres:postgres@localhost:55432/bookings npm start

# the store tests and the chaos run against it
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bookings npm test
CHAOS_STORE=pg DATABASE_URL=postgres://postgres:postgres@localhost:55432/bookings npm run chaos
```

## ASSUMPTIONS

The brief says no database. The default uses none; Postgres is an optional extra behind `STORE=pg`
to show the production path.

The brief lets me define the rest. I did not send questions to Pentice, so every point here is my
own reading.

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
    a delivery that waits behind a long backoff. All of these are demo values. In production the ack timeout and
    the backoff cap would be minutes, and a `stuck` delivery would raise an alert to a person
    instead of only a log line and a count in `/metrics`. They are env variables.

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

## NOT BUILT

| Not built | Why, and what I would do |
|---|---|
| Postgres as a finished production store | A Postgres store is built behind a switch (`STORE=pg`): unique indexes on the code and on the reservation, booking and delivery in one transaction, `FOR UPDATE SKIP LOCKED` for the claim, and two server processes can share it (QA scenario S15). What it still lacks: a migration tool (the tables are made with `CREATE TABLE IF NOT EXISTS` at start), backups, and a pool that is really used: inside one process the store still runs one call at a time, to keep the same ordering promise as the file store. The file store itself stays single-process: two processes on one file would overwrite each other. |
| A stronger guard on `GET /:code` | There are about 60 million codes. A limit on failed lookups is built (10 unknown codes per IP per minute, then `429`), but it is per IP only. So guests who share one building Wi-Fi can be locked out for up to 60 seconds by one scanner on that network, and a scanner with many addresses is not stopped. In production I would also limit per code prefix or per device, make the code longer, and keep the counters in a shared store. Behind a reverse proxy the server must be told to trust the proxy's forwarded address, or every guest shares one counter. |
| Accounts for the ops routes | `/ops/*` is guarded by one shared token (`OPS_TOKEN`). No users, no roles, no audit trail beyond one log line per manual resend. |
| A console for more than one server process | The live log is a ring of the last 200 log events in the memory of one process. With two server processes (possible on Postgres) each console shows the log of the process it is connected to. The counts and the deliveries come from the store, so they are right. Next: events in the database or on a bus. Also, the page's JavaScript has no unit tests: it is covered by the browser walk only. |
| Automated tests for the console page | The server side of the console is tested (routes, event buffer, redaction). The JavaScript in the page is not: it was checked by hand in a real browser, four passes. Four of its defects were found that way and one by review. Production: a Playwright test in CI for the page. |
| Auth on `POST /bookings` | The brief does not ask for it. A real booking system would call this with a service key. |
| A real channel (email, SMS, push) | The brief says to simulate it. The sender is one small file (`src/delivery/channel.ts`), a real provider would replace it. |
| A second channel when a guest stays unreachable | The server retries forever on one channel. After the `stuck` flag I would fall back to SMS or email, or page a person. |
| More than one device per guest | One contact is one device here. With several, the ack of any one would count. |
| An opaque device id | A device is addressed by the guest's contact, so an email or a phone number sits in the path of two calls: the server's send to the device and the device's "I am online" call. The server's logs hide it now. The simulator's own request log still prints it, and a path is also seen by proxies and access logs I do not control. Production would give each device an opaque id at registration and use only that in URLs. |
| A device that remembers across restarts | "Shown once" depends on the device knowing which message ids it has seen. The simulator keeps them in memory. A real device app would store them, and the server could also stop resending a message that is older than the booking is useful. |
| A secret per device and per direction | One `WEBHOOK_SECRET` signs the server's messages to every device and every device's "I am online" call. So any device could sign that call for another guest. The time in a signed call is not checked for age either: a replayed call only makes a retry due early. Production: one key per device, given at registration, and a short validity window. |
| A lease that starts when the send starts | The lease of a claimed delivery is counted from the claim. The send goes out a moment later, after the store call returns. If the store queue is ever slower than the gap between the two timeouts (1 second by default), a retry can start while the first send is still open. The result is one more copy on the wire, which the device drops. Fix: count the lease from the send, or sweep at lease plus send timeout. |
| A masked code for support staff | The timeline shows no code at all. Support may need the last two characters to help a guest. |
| A store query for expired leases | Each tick reads every delivery to find ack timeouts, and `/metrics` does the same, with both stores: the store interface has no "expired leases" query yet. With the file store each write also saves the whole file. Fine for a demo, O(n) at scale. With Postgres the fix is one indexed query. |
| A file store that survives a power cut | The file is written to a temp file, synced, and renamed. The folder is not synced after the rename, so after a power cut (not after a process crash) the last write can be missing. The file itself is never half written. Fix: one `fsync` on the folder. |
| A test that reads the real log | Every automated test runs with logging off. The redaction is tested as a function, and the live log's field list too, but no test starts the server with its real logger and checks that no code and no contact comes out. That is proven only by the curl scenarios, which search the server log, and by reading the console's stream. Next: one integration test that captures the log over a booking, a lookup, an "online" call, an ack and a resend. |
| A test where two claims really overlap on the file store | The test named "two concurrent claimDue calls" runs on one store, and a store runs its calls one after another, so the two claims never overlap. It proves the claim is atomic, not that it is safe under overlap. Only the Postgres test with two store instances overlaps for real, and it does not check that both instances got rows. |
| A crash inside the automated tests | The restart test stops the server cleanly. A kill in the middle of a send (`kill -9`) is only in the curl scenario S10. |
| Tests that forgive a slow machine | A few end to end tests expect an exact number of attempts with a 200 ms ack timeout, and the shutdown tests allow about 200 ms of slack. They passed 6 runs of 6 here. On a loaded machine they can fail without a bug. |
| Code expiry, cancelling a booking | Not in the brief. Both are a new state on the delivery and one check in the dispatcher. |
| A metrics backend | `/metrics` is plain JSON. Prometheus format and alerts on `stuck` would be next. |
| Phone layout polish on the device page | On a phone the last table column needs a small sideways scroll. |

## AI LOG

AI wrote almost all of the code. An AI session drafted the design plan from the brief and my
workflow. I reviewed it and made the decisions at each checkpoint. The full log, written while
working, is [AI_LOG.md](AI_LOG.md). This is the short version.

**How I set it up**

| Role | Tool | What it did |
|---|---|---|
| Planner | An AI session, before the first work session | Drafted the design plan from the brief and my workflow: stack, design, phases, the must-pass tests. |
| Orchestrator | Claude Code (Claude Fable 5.2) | Wrote the shared types and the protocol document first, then one written brief per task. Reviewed every diff, ran the checks itself, committed. |
| Implementers | Claude Code with Claude Opus 5.5 (bookings and store, delivery engine, health, metrics, demo, and the three extras of round 2), Claude Sonnet 5.5 (device page), Codex CLI (device simulator) | One bounded task each, in a separate session that sees only the brief. They never commit. |
| Reviewers | Claude Opus 5.5 and Codex, as a debate | One model looks for problems, the other argues against them and adds its own, the first makes the final call. Posted on every pull request. |
| UI tester | Claude Sonnet 5.5 driving Playwright | Opened the device page in a real browser, recorded the walk-through. |

The two implementers that built the two sides of the wire (server and device) never saw each
other's code. They both worked from `docs/PROTOCOL.md`. The first end to end run passed, which told
me the contract was good enough.

**Where I changed the AI plan**

At each checkpoint I got the diff and the list of places where the protocol or the build had left
the plan, and I decided each one.

Checkpoint 1, the core (bookings API, store, device simulator):

- Changed: guests were compared exactly, so `Ana@x.com` against `ana@x.com` was "another guest" and
  got a `409`. Now the compare ignores case, for names too.
- Changed: every client error had become a `400`. I kept one error shape but the real status
  (`400`, `413`, `415`).
- Kept, against the plan: the plan did not say how the device gets the ack token. The orchestrator's
  protocol, written before the build, put it inside the message, made with a second secret that only
  the server has.
- Kept, against the plan: the plan showed the whole delivery record in the timeline, code included.
  That gives the code to the booking caller with one extra call. The timeline has no code.
- Kept: the code is hidden in the request log, a write works on a copy and is swapped in only after
  the file is saved, and a phone that is off answers `503` before the signature check.

Checkpoint 2, the delivery engine:

- Changed: on shutdown the build closed the HTTP server first and called a lost ack "safe, because
  it is sent again". I turned the order around: stop sending, wait a short time for the last acks,
  then close.
- Changed: the "device is online" call was unsigned, with the reason that it can only cause an
  early retry. Now it is signed like every other call from the device.
- Changed: the build argued that the atomic claim in the store makes an overlap guard on the tick
  useless. True for correctness. I added the guard anyway: a skipped tick is cheaper than a useless
  one.
- Kept: the order of checks on an ack (`400`, `401`, `404`), and no special code for a restart.

Checkpoint 3, review findings and the documents:

- Decided: the one open review finding (the "device is back online" shortcut can miss a delivery
  whose send is still open) is written under NOT BUILT, not fixed. Changed later, in the last
  extras round: fixed, with a test for the exact race and a scenario that fails on `v1.1`.
- Decided: I had not sent questions to Pentice, so "never twice" and the public `GET /:code` are
  stated as my own assumptions.

Checkpoint 4, the extras round:

- Chosen: the ops view with a manual resend, the limit on failed lookups, the chaos run with
  numbers, the reconciliation check. Skipped: two smaller ones.
- Decided: the ops routes need a token, and the lookup limit counts misses only.
- Kept: the orchestrator's change to its own rule, made after the first real run of the scenario:
  a badly formed code does not count as a miss (a browser's `/favicon.ico` request would have
  locked a guest out).
- Added to NOT BUILT: the limit is per IP, so guests on one shared Wi-Fi can lock each other out.

Checkpoint 5, the second extras round:

- Asked before the merge: a Docker run with the ops token, and why a scenario said "429 after 5"
  when the default is 10. The scenario used a lower setting and did not say so. Now it does.
- Chosen: percentiles in `/metrics`, the fix of the open review finding, and a Postgres store as a
  stretch on its own branch, with a rule: not fully green by 22:30 means not merged.
- Changed: TIME SPENT became a session table that every pull request updates, after a tag was about
  to carry a stale number.
- Asked: CI must run the Postgres tests, not skip them. The job now fails when any test is skipped.
- Chosen, late: a live ops console, with a hard stop and a fallback (diagram and timeline with
  polling only) if the live log was not green in time. It was.

**Where the AI was wrong and nobody had asked**

- The device view returned the ack token of every message, because the simulator copied the whole
  incoming message into its inbox. No reviewer and no test caught it. It showed up in the output of
  the first real demo run. The test now lists the exact fields.
- The request log printed the URL, and the URL of `GET /:code` is the code. One implementer caught
  that and hid it. Then two review rounds found three more ways around the same 10-line function
  (a trailing slash, a percent-encoded code, an absolute URL). The idea was right from the start,
  the edge cases were not.
- A guest contact longer than 100 characters got a `414` from the simulator on every try, so that
  guest would never be delivered. Found by the implementer of the other side.
- The device page was written by a model that never opened a browser, and it said so. The Playwright
  pass found the inbox table wider than its card, with the resend counter and the timeline link
  hidden.
- The review tool itself crashed once: one model used a category name the tool does not know, and
  nothing was posted. The findings were still in its cache. Two of them were real bugs.
- A QA script written by the AI had a quoting mistake that made the chaos scenario pass by luck in
  one run and fail in the next. The server was right both times.
- The live log of the console showed a guest's email address the first time it ran for real: it
  was inside the URL of the "device is online" call. The same line had been in the request log
  since that route was added. Three AI reviews had read the route and passed it. The console made it visible. Both are fixed by
  the same redaction function.
- The browser pass on the console made two false claims next to its three real findings, in its
  report to the orchestrator: that the backoff grows to 2 minutes, and that a resend of a delivered
  message answers `200`. (Its evidence file words them more softly: "the backoff grew far above the
  5 s stated", and no `409` text on the page.) Both were checked against the running server with
  `curl` before any code was changed. That output was not kept. What is on disk is the browser log
  of the next pass: every wait in it is under the 5 second cap of that run, and the resend answers
  `409`. An AI tester can be wrong in the same confident voice as when it is right.
- The Postgres store was written by a session that could not reach a database, so none of its SQL
  had ever run. The SQL was right. The one bug was in plain TypeScript: the update callback got a
  copy of the delivery that still shared the `history` array with the original. The store contract
  test caught it on the first real run.

- The documents were written by the AI too, and they claimed more than the code does. A last
  read-only review of `v1.2`, with four AI reviewers and a check of each of their findings, found
  about 20 such places out of about 150 claims: "never two sends open for one message" (not
  guaranteed), "seven methods" (there are eight), two different counts of the console's browser
  passes in one README, and my own defense notes still describing `v1.0`. It also found the one
  real hole: with the default secrets anyone who knows a reservation id could send a valid ack. I
  ran that against a real server before believing it: a booking was marked delivered with no send
  at all. The server now refuses to start with those secrets.

**What I do not trust it with**

"All tests pass." The implementer sessions run in a sandbox that cannot open a port, so they could
not run their own end to end tests, and they said so. Every check was run again outside the sandbox
before a commit, and the QA scenarios run against real processes with curl.

## TIME SPENT

Every minute is counted, in two parts. The total is over the 4 hours, and I would rather say that
than hide it: the build to `v1.2` took 3 h 32 min, and I then spent 50 more minutes on a demo
video, a last review and its fixes.

**Build to `v1.2`: 212 minutes**

| Session | Start to end (Cairo) | Minutes | What |
|---|---|---|---|
| Pre | not timed | about 5 | Read the brief. The design plan was drafted by an AI session, so it is not in my time |
| 1 | 2026-12-20 19:04 to 21:02 | 116 | Core, delivery engine, first extras, documents |
| 1, tag | 2026-12-20 21:02 to 21:05 | 3 | Merge of the last pull request, check on a fresh clone, tag `v1.0` |
| 2 | 2026-12-20 21:10 to 22:38 | 88 | Ops extras (`v1.1`). Metrics percentiles, the gap fix, the Postgres store, the ops console, merge and tag `v1.2` |
| **Sum** | | **212** (3 h 32 min) | 5 + 116 + 3 + 88 |

**After `v1.2` (demo video, review, fixes): 50 minutes**

| What | Start to end (Cairo) | Minutes |
|---|---|---|
| A demo video of `v1.2`: a new recording of the ops console, cut and captioned | 2026-12-20 22:41 to 22:57 | 16 |
| A read-only review of `v1.2` as a reviewer would do it, and reading its findings | 2026-12-20 22:57 to 23:08 | 11 |
| The fixes from that review: the server refuses known secrets, `pg` optional, the documents corrected, two new diagrams drafted, all checks and scenarios again | 2026-12-20 23:08 to 23:31 | 23 |
| **Sum** | | **50** |

**Total: 262 minutes (4 h 22 min)** = 212 + 50.

What is not in it: the breaks between the blocks (21:05 to 21:10 and 22:38 to 22:41), and one
2-minute wait with no work in session 1 (20:37 to 20:39), so session 1 is 118 minutes on the clock
and 116 counted. The last 4 minutes of session 2 (22:34 to 22:38) include about one minute of
waiting for CI, and that minute is counted. The times come from `date` on my machine, and
[TIME_LOG.md](TIME_LOG.md) has every phase. Several AI sessions worked at the same time, so this
is my wall-clock time, not the sum of what the machines did. This table is updated in every pull
request before its merge.

## DESIGN

[docs/DESIGN.md](docs/DESIGN.md): two diagrams, sixteen decisions with the reason for each.

[docs/PROTOCOL.md](docs/PROTOCOL.md): every endpoint, the message format, the states, how the
simulated device behaves.

## QA

[docs/QA.md](docs/QA.md) has the detail. In short:

- 370 automated tests. Without a database at hand it is 341: the 29 Postgres store tests skip
  themselves. CI runs two jobs on every pull request: the default one with the `pg` package
  deleted (341), and an optional one with a Postgres service (370), which fails if any test is
  skipped.
- 15 scenarios against real processes with curl: happy path, offline, lost ack, slow ack, duplicate
  ack, idempotent POST, concurrent POST, bad input, bad signature, restart with `kill -9`, chaos
  with 50 bookings, the ops view with manual resend, the lookup limit, a device that says online
  while a send is open, and two server processes on one Postgres database. 15 of 15 pass.
- Recorded walks in a real browser: the device page, and the ops console (four passes: four
  defects found in the browser and one by review, each fixed and checked in the next pass).
- A chaos run with numbers (`npm run chaos`, one laptop, code commit `e18e58a`), on both stores:

| | File store, healthy (100) | Postgres, healthy (100) | File store, chaos (500) | Postgres, chaos (500) |
|---|---|---|---|---|
| Delivered | 100.0% | 100.0% | 100.0% | 100.0% |
| Time to delivered, p50 | 545 ms | 265 ms | 2,453 ms | 1,085 ms |
| Time to delivered, p95 | 743 ms | 355 ms | 8,442 ms | 4,558 ms |
| Messages received by devices | 100 | 100 | 706 | 764 |
| Confirmations shown to guests | 100 | 100 | 500 | 500 |
| Reconciliation problems | 0 | 0 | 0 | 0 |

How to read it. The chaos columns mostly measure how long the script kept phones off, not the speed
of the server. The healthy columns are the honest ones: half a second at the median on the file
store is the price of "no database", because every state change rewrites the whole file. Postgres
halves it. It does not do better than that here, because inside one process the store still runs
one call at a time, and one delivery is four round trips. What Postgres really adds is the second
server process.
