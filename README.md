# Booking Confirmation Delivery

This is my Pentice code challenge. A booking comes in, the server makes a 5-character confirmation
code and sends it to the guest's device over a simulated channel. The server keeps trying until the
device confirms it, and a device shows the same confirmation only once.

![System design: the life of one confirmation in six steps](docs/system-design.svg)

1. The Booking API saves the booking and its delivery in one write to the store.
2. The dispatcher (the part that sends) claims the due delivery and sets a lease, a deadline for
   the ack.
3. The dispatcher sends the message to the guest's device, signed.
4. The device shows the confirmation once and sends its ack (acknowledgment) to the Ack API.
5. The Ack API marks the delivery `DELIVERED` in the store.
6. The ops console (a page for the person on call) reads the deliveries and can ask for a resend.

No ack before the lease ends? The delivery goes back to `PENDING`, waits a random backoff (a pause
that grows with each try), and is sent again with the same `messageId`. The device drops a repeat.
The states of one delivery and the lost-ack story, as two diagrams:
[docs/diagrams.md](docs/diagrams.md).

## Demo video

[![Demo: retries, a phone that never confirms, a stuck delivery, a manual resend](docs/demo/demo.gif)](docs/demo/demo.mp4)

66 seconds of the ops console, recorded on `v1.2`, then cut and captioned. Click it for the
full-size video ([demo.mp4](docs/demo/demo.mp4)).

Recorded on `v1.2`, before change 1. Change 1 is described below.

## Results at a glance

| What was checked | Result |
|---|---|
| Automated tests (`npm test`) | 431 pass with no database. 474 pass with a Postgres at hand: 43 more, for the optional Postgres store. On `main` these were 341 and 370 |
| Scenarios against real processes, with `curl` | 15 of 15 pass, and again on this branch. One of them kills the server with `kill -9` in the middle of a send |
| Change 1: scenarios against real processes, with `curl` | 15 of 15 pass, 144 checks: SMS and email, a change while the old contact is off, a late ack from the old contact, a change back, a restart after a change, a `v1.3` store file, two servers on Postgres |
| Change 1: an ack and a contact change at the same moment | 100 rounds in a test and 20 rounds over real HTTP. Every round ended in one of the two allowed results, never in both and never in neither (real run: ack first 6, change first 14) |
| Change 1: the case I cannot close, forced | 40 bookings, each with its old contact in a random device mode (31 of the 40 in a fault mode), and a contact change 400 ms after each booking. 26 changed before the ack. In 13 of those 26 the old contact had already shown the code, so the guest saw it on both. The script makes this case happen. It is not a rate for real guests |
| Chaos run, default file store | 500 of 500 delivered, each shown once, 706 copies on the wire. p50 2,453 ms, p95 8,442 ms |
| Chaos run, optional Postgres store | 500 of 500 delivered, each shown once, 764 copies on the wire. p50 1,085 ms, p95 4,558 ms |
| Healthy network, 100 bookings | File store: p50 545 ms, p95 743 ms. Postgres: p50 265 ms, p95 355 ms |
| Check of the books after each chaos run | 0 problems on both stores: one delivery per booking, unique codes, no orphans |

One laptop. The chaos and healthy rows are from code commit `e18e58a` on `main`. The test counts
and the change 1 rows are from code commit `7e1a83a` on this branch, the last commit that changes code. The times are from booking to
delivered: p50 is the median, p95 is the slow end (95 of 100 are faster). The chaos rows mostly show how long the script kept phones
off. The healthy row shows the server's own speed. Detail and how to run it again:
[docs/QA.md](docs/QA.md).

[One-page summary](docs/summary.png)

Made on `v1.3`, before change 1. Change 1 is described below.

## Change 1: SMS or email, and a contact change

The branch `change-1` holds this change. It is
[pull request 8](https://github.com/ahmed-elnashar/booking-confirmation-delivery/pull/8) against
`main` and is not merged.

> Guests can now receive the code by SMS or by email. If a guest changes their contact before they
> acknowledge, the code must go to the new contact only, and the guest must still never receive the
> same confirmation twice.

My approach in 5 lines:

1. A contact is now a channel, SMS or email, plus an address. Old requests without a channel work
   as before.
2. The guest changes the contact with one new call. It is one write: the booking and its delivery
   get the new contact together, and the next send goes to the new contact at once.
3. It stays one delivery with one message id and one code. So a device that already has the message
   does not show it again, also when the guest changes back.
4. Every ack says which send it answers. An ack for a send from before the change is ignored, so
   only the new contact can complete the delivery.
5. Two limits I cannot remove. A send that had already started can still reach the old contact.
   And if the old contact had already shown the code, the guest sees it on both.

[![Change 1: a contact change before the ack, in the console, the simulated inboxes and the timeline](docs/demo/change-1.gif)](docs/demo/change-1.mp4)

40 seconds: a booking by email whose acks are late, the contact change to SMS with one call, the
console row going from `a***@example.com` to `+***67`, the two simulated inboxes, the timeline with
`ignoredAcks`, and `DELIVERED`. Click it for the full-size video
([change-1.mp4](docs/demo/change-1.mp4)).

Recorded on code commit `802aa15` of this branch, then cut and captioned. One later code commit,
`7e1a83a`, adds a log line that the clip does not show. In this take the email inbox had already shown the code before the change,
so the clip also shows the second limit of line 5.

The design is decision 17 in [docs/DESIGN.md](docs/DESIGN.md), the calls are in
[docs/PROTOCOL.md](docs/PROTOCOL.md), and what was measured is in the table above and in
[docs/QA.md](docs/QA.md), section 6. The two diagrams of a contact change are in
[docs/diagrams.md](docs/diagrams.md).

## HOW TO RUN

You need Node 22 or newer. Nothing else: no database, no external service.

```bash
npm ci
DEV_SECRETS=1 npm start              # terminal 1: the server on http://localhost:3000
DEV_SECRETS=1 npm run start:guest    # terminal 2: simulated guest devices on http://localhost:4000
```

The server does not start without three secrets: `WEBHOOK_SECRET`, `ACK_SECRET` and `OPS_TOKEN`.
`DEV_SECRETS=1` fills them with known demo values, for a run on your own machine only. The tests,
the demo, the chaos run and Docker bring their own secrets and need no flag.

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

To see a retry, switch a phone off, book, then switch it back on:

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

Or by clicking: http://localhost:4000 shows every device, its inbox, and buttons for the modes
(`online`, `offline`, `flaky`, `lose-ack`, `slow-ack`).

**Change 1.** A booking by SMS to a phone that is off, then the guest changes to an email before
the code is acknowledged:

```bash
curl -X PUT http://localhost:4000/devices/%2B201001234567/mode \
  -H 'content-type: application/json' -d '{"mode":"offline"}'
curl -X POST http://localhost:3000/bookings -H 'content-type: application/json' \
  -d '{"reservationId":"R300","guest":"+20 100 123 4567","channel":"sms"}'
curl http://localhost:3000/bookings/R300/delivery     # PENDING, attempts go up
curl -X PUT http://localhost:3000/bookings/R300/contact -H 'content-type: application/json' \
  -d '{"guest":"cara@example.com","channel":"email"}'         # 200, "changed": true
curl http://localhost:3000/bookings/R300/delivery     # DELIVERED, sendsToOldContacts: the sends before the change
curl http://localhost:4000/devices/cara%40example.com      # the code is here
curl http://localhost:4000/devices/%2B201001234567         # and not here: received 0
```

A second change after that is refused with `409 already_delivered`.

**Postgres instead of the file (optional).** The default store is a JSON file, as the brief asks.
The same server also runs on Postgres. The `pg` package is optional and is loaded only with
`STORE=pg`.

```bash
DEV_SECRETS=1 STORE=pg DATABASE_URL=postgres://postgres:postgres@localhost:55432/bookings npm start
```

**Demo.** The whole story in one terminal, about 10 seconds: a phone that is off, the retries, the
phone coming back, the delivery, the lookup by code, and a guest whose acks get lost.

```bash
npm run demo
```

**Chaos.** 100 bookings on a healthy network, then 500 while phones go off, drop messages, lose
acks and ack late.
It prints the numbers of the table above and checks the books at the end.

```bash
npm run chaos
CHAOS_STORE=pg DATABASE_URL=postgres://postgres:postgres@localhost:55432/bookings npm run chaos
npm run reconcile    # the same check of the books, on ./data/store.json
```

**Console.** One page for the person on call, no build step
([screenshot](docs/console.png)). It shows live counts, every delivery with its timeline, and a
live log. No confirmation code and no full guest contact reaches the page. The ops routes behind
it need the ops token in a header. With `DEV_SECRETS=1` the token is `dev-ops-token`.

```bash
open http://localhost:3000/console      # type the token once, it is kept in memory only

# What is not delivered yet (add ?stuck=true for only the stuck ones). No code, masked guest.
curl -H 'x-ops-token: dev-ops-token' http://localhost:3000/ops/deliveries

# Send one again now, without waiting for the backoff. Same message, safe to repeat.
curl -X POST -H 'x-ops-token: dev-ops-token' \
  http://localhost:3000/ops/deliveries/<messageId>/resend
```

**Docker.** Same ports, on `127.0.0.1`. The first start makes random secrets and keeps them in a
volume.

```bash
docker compose up --build
docker compose exec server sh -c 'grep OPS_TOKEN /secrets/env'    # the ops token for the console
STORE=pg docker compose --profile pg up --build                   # the same on Postgres 17
```

**Tests and checks.** The three I ran before every merge:

```bash
npm test             # 431 tests, about 11 seconds
npm run typecheck
npm run lint
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bookings npm test    # all 474
```

Other endpoints: `GET /health` and `GET /metrics` (counts, p50 and p95). Every setting is an env
variable with a default, see [`src/config.ts`](src/config.ts). The defaults are short on purpose (an
ack is awaited for 3 seconds, the wait between retries is capped at 30 seconds) so a demo does not
take minutes. Every endpoint and the message format: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## ASSUMPTIONS

The brief says no database. The default uses none; Postgres is an optional extra behind `STORE=pg`
to show the production path.

These are the choices that shape the design. All 21, and 11 more for change 1, with the reason for
each: [docs/ASSUMPTIONS.md](docs/ASSUMPTIONS.md).

The brief left these open, so I chose:

- **The channel is a signed webhook to the guest's device, and the ack is a separate call back.**
  A `200` from the device only means the network carried the message. Only the ack call counts as
  delivered.
- **"Never receive the same confirmation twice" means: a device shows it once.** A lost ack looks
  the same as a lost message, so the server has to send again. Every retry has the same
  `messageId`, and the device drops a message it already has. This has two limits. The device must
  remember the ids it has seen. And since change 1: a guest who changes the contact after the old
  one has already shown the code sees it on both.
- **The server never gives up.** After 10 attempts a delivery is flagged `stuck`, logged and
  counted, and the retries go on.
- **The code is a secret that belongs to the guest.** It is not in the POST response, not in the
  delivery timeline, not in the ops routes and not in the server's log.
- **`GET /:code` is public, as the brief shows it.** It masks the guest contact
  (`a***@example.com`). It answers as soon as the booking exists and says how far the delivery is.
- **`POST /bookings` is idempotent per `reservationId`** (safe to repeat). The same reservation
  again gives `200` and the same booking, not a second code. With another guest it gives `409`.
- **A booking is a `reservationId` and a guest contact,** as in the brief's example. Other fields
  are ignored. Without a `channel` the guest is any text: it is an address for the simulated
  channel. With a `channel` (`sms` or `email`, change 1) the address is checked for it.
- **Change 1: "to the new contact only" means the server starts no send to the old contact once
  the change is saved.** One send that had already started can still arrive there. An ack for a
  send from before the change does not count, and after the ack a change is refused with `409`.
- **Change 1: the contact change has no access check,** like `POST /bookings`. It is a call of the
  booking system.
- **Codes are lowercase `a-z0-9`,** like `a2b34` in the brief. `GET /A2B34` works too. Codes do
  not expire.
- **One guest contact is one device, and there is one server process.** The file store has no
  lock between processes.
- **A write is all or nothing.** It works on a copy, saves the file (temp file, then rename), and
  only then becomes visible. Every store call is async.
- **The server refuses to start with secrets everyone knows.** The repo is public, so a default
  secret is no secret. The known demo values work only with an explicit `DEV_SECRETS=1`.
- **Demo timings are short on purpose.** In production the ack timeout and the backoff cap would
  be minutes, and a `stuck` delivery would alert a person.

## NOT BUILT

The ones that matter most. All 23, and 9 more for change 1, with what I would do about each:
[docs/NOT-BUILT.md](docs/NOT-BUILT.md).

| Not built | What I would do |
|---|---|
| A real channel (email, SMS, push) | The brief says to simulate it. With change 1 a booking names `sms` or `email`, and both still end in a simulated inbox. A real provider has no device that acks and none that drops a repeat: that needs the provider's receipt, or a link the guest opens |
| Change 1: cancelling the send that is already open | A contact change does not stop a send to the old contact that has already started. Next: abort the request in the process that holds it, and tell the other process when there are two. A request that has left cannot be called back |
| Change 1: taking back a code the old contact already showed | The guest then sees it on both contacts. The server cannot know: the ack that would tell it did not arrive. A product answer would be a "this code moved" message, or a new code after a change |
| Change 1: auth on the contact change | Whoever knows a reservation id can point a code that is not acknowledged yet at another contact. Next: the same service key as for bookings |
| A second channel when a guest stays unreachable | The server retries forever on one channel. After the `stuck` flag: fall back to SMS or email, or page a person |
| Postgres as a finished production store | It runs behind `STORE=pg` and two server processes can share it. It still lacks a migration tool, backups, and a pool that is really used |
| A stronger guard on `GET /:code` | There are about 60 million codes. Failed lookups are limited per IP only (10 per minute, then `429`). Next: a longer code, a limit per device, shared counters |
| Auth on `POST /bookings` and accounts for the ops routes | The brief does not ask for the first. The ops routes share one token: no users, no roles, no audit trail |
| An opaque device id | A device is addressed by the guest's contact, so an email sits in the path of two calls. The server's logs hide it, a proxy would not. Next: an id given at registration |
| A secret per device | One secret signs the messages to every device. Next: one key per device and a short validity window |
| A device that remembers across restarts | "Shown once" needs the device to know the ids it has seen. The simulator keeps them in memory, a real app would store them |
| A lease that starts when the send starts | The lease is counted from the claim. If the store is ever very slow, a retry can start while the first send is open. The device drops the extra copy |
| A file store that survives a power cut | The folder is not synced after the rename, so the last write can be missing after a power cut. The file is never half written. Fix: one `fsync` on the folder |
| A log test for every route | One test now reads the real log over one long story (change 1). The routes outside that story are covered only by the `curl` scenarios |
| Automated tests for the console page | The server side is tested. The page's JavaScript was checked by hand in a real browser |

## AI LOG

AI wrote almost all of the code and the first draft of every document. An AI session drafted the
design plan from the brief and my workflow. I reviewed it and made the decisions at each
checkpoint. The long version is [docs/AI.md](docs/AI.md), the log written while working is
[AI_LOG.md](AI_LOG.md).

| Role | Tool | What it did |
|---|---|---|
| Planner | An AI session, before the first work session | Drafted the design plan: stack, design, phases, the must-pass tests |
| Orchestrator | Claude Code (Claude Fable 5.2) | Wrote the shared types and the protocol first, then one written brief per task. Reviewed every diff, ran the checks itself, committed |
| Implementers | Claude Opus 5.5, Claude Sonnet 5.5, Codex CLI | One bounded task each, in a session that sees only its brief. They never commit |
| Reviewers | Claude Opus 5.5 and Codex, as a debate | One looks for problems, the other argues against them, the first makes the final call. Posted on every pull request |
| UI tester | Claude Sonnet 5.5 driving Playwright | Used the pages in a real browser and recorded it |

The two sessions that built the two sides of the wire (server and device) never saw each other's
code. Both worked from [docs/PROTOCOL.md](docs/PROTOCOL.md), and the first end to end run passed.

**Where I changed the AI plan**

- Guests were compared exactly, so `Ana@x.com` against `ana@x.com` got a `409`. Now the compare
  ignores case.
- Every client error had become a `400`. I kept one error shape and the real status.
- On shutdown the build closed the HTTP server first. I turned it around: stop sending, wait a
  short time for the last acks, then close.
- The device's "I am online" call was unsigned. Now it is signed like every other call.
- Kept, against the plan: the delivery timeline shows no code. The plan showed the whole record.
- Postgres came in only as an optional extra, with a rule: not fully green by 22:30 means not
  merged.
- After the last review I decided: the server must refuse to start with known secrets, which is
  stricter than what the AI proposed, and every minute goes into TIME SPENT.

**Where the AI was wrong**

- With the default secrets, anyone who knew a reservation id could send a valid ack, and the
  guest would never get the code. Four AI reviewers did not see what those defaults allow. I ran
  it against a real server before believing it. Fixed.
- The server's log printed a guest's email, inside a URL. Three AI reviews had passed that route.
  It showed up the first time the console ran for real.
- The device view returned the ack token of every message. No reviewer and no test caught it. The
  first real demo run did.
- The documents claimed more than the code does. A last review found about 20 such places in
  about 150 claims, and I corrected them.
- An AI browser tester reported two things that were false, in the same confident voice as its
  three real findings.

**Change 1**

Built the same way, from a written plan that I reviewed with a second AI session as reviewer
before any code. My own decisions: an ack from the old contact is ignored, the full build, one ack
token format, no auth on the change route, the demo clip. The second AI session proposed five more
changes that I approved. Both lists are in [docs/AI.md](docs/AI.md). Where it went wrong:

- The ack route had a real bug while its tests were green: half of its decision came from a value
  read before the store write, so a contact change in between would have let the old contact's
  ack complete the delivery. The plan said to decide inside the write. No test covered that
  window: the plan had none, and neither review of the plan asked for one. It was found by reading
  the diff, and now a test fails without the fix.
- Two sessions edited existing test lines without being asked. Put back.
- One test said "logged" in its name and never read the log. It does now.
- The first QA scripts could pass without the behaviour. All 15 were rewritten.
- Two sessions could not run their own tests in the sandbox (no database, no sockets), and said
  so. Both sets passed on the first real run.

**What I do not trust it with**

"All tests pass." The implementer sessions ran in a sandbox that mostly could not open a port, so
they could not run their own end to end tests, and they said so. Every check was run again outside
the sandbox before a commit, and the QA scenarios run against real processes with `curl`.

## TIME SPENT

The brief's core was done and tagged `v1.0` at 124 minutes. The total is over the 4 hours:
287 minutes (4 h 47 min). Every row below is counted, in two parts. The build to `v1.2` took
3 h 32 min. After it I spent 75 more minutes on a demo video, a last review, its fixes, and this
README.

**Build to `v1.2`: 212 minutes**

| Session | Start to end (Cairo) | Minutes | What |
|---|---|---|---|
| Pre | not timed | about 5 | An AI session drafted the plan before I started. I read the brief and the plan in about 5 minutes |
| 1 | 2026-12-20 19:04 to 21:02 | 116 | Core, delivery engine, first extras, documents |
| 1, tag | 2026-12-20 21:02 to 21:05 | 3 | Merge of the last pull request, check on a fresh clone, tag `v1.0` (124 minutes so far) |
| 2 | 2026-12-20 21:10 to 22:38 | 88 | Ops extras (`v1.1`). Metrics percentiles, the gap fix, the Postgres store, the ops console, merge and tag `v1.2` |
| **Sum** | | **212** (3 h 32 min) | 5 + 116 + 3 + 88 |

**After `v1.2`: 75 minutes**

| What | Start to end (Cairo) | Minutes |
|---|---|---|
| A demo video of `v1.2`: a new recording of the ops console, cut and captioned | 2026-12-20 22:41 to 22:57 | 16 |
| A read-only review of `v1.2` as a reviewer would do it, and reading its findings | 2026-12-20 22:57 to 23:08 | 11 |
| The fixes from that review: the server refuses known secrets, `pg` optional, the documents corrected, two diagrams drafted, all checks and scenarios again | 2026-12-20 23:08 to 23:31 | 23 |
| This README in a shorter order, the diagrams, a check of how it shows on github.com in light and dark | 2026-12-20 23:31 to 23:48 | 17 |
| The last pull request: review, merge, tag `v1.3`, check on a fresh clone, cleanup | 2026-12-20 23:48 to 23:56 | 8 |
| **Sum** | | **75** |

**Total: 287 minutes (4 h 47 min)** = 212 + 75.

The tag `v1.3` shows 291 here. Its last row was an estimate of 10 minutes, written before the
work, and the row before it ended 2 minutes early. These are the measured numbers.

What is not in it: the breaks between the blocks (21:05 to 21:10 and 22:38 to 22:41), one 2-minute
wait with no work in session 1 (20:37 to 20:39), so session 1 is 118 minutes on the clock and 116
counted, and the few minutes after the tag `v1.3` for correcting this table. The last 4 minutes of
session 2 (22:34 to 22:38) include about one minute of waiting for CI, and that minute is counted.
The times come from `date` on my machine, and [TIME_LOG.md](TIME_LOG.md) has every phase. Several
AI sessions worked at the same time, so this is my wall-clock time, not the sum of what the
machines did.

## DESIGN

- [docs/DESIGN.md](docs/DESIGN.md): two diagrams, seventeen decisions with the reason for each.
- [docs/diagrams.md](docs/diagrams.md): the states and the lost-ack story.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): every endpoint, the message format, the states, how the
  simulated device behaves.

## QA

[docs/QA.md](docs/QA.md) has the detail: the test levels, the 15 scenarios with their checks, the
chaos tables for both stores, the recorded walks in a real browser, a table of what the QA found,
and the 15 scenarios of change 1. CI runs two jobs on every pull request: the default one with the
`pg` package deleted (431 tests), and an optional one with a Postgres service (474), which fails
if any test is skipped.
