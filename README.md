# Booking Confirmation Delivery

Pentice code challenge. A booking comes in, the server makes a 5-character confirmation code, and
delivers it to the guest's device over a simulated channel. The device has to acknowledge it. If it
does not (phone off, bad connection, lost ack), the server keeps trying until it does, and the guest
still sees the confirmation only once.

## HOW TO RUN

You need Node 22 or newer. Nothing else: no database, no external service.

```bash
npm ci
npm test         # 231 tests, about 10 seconds
npm run demo     # the whole story in one terminal, about 10 seconds
```

`npm run demo` starts everything in one process and shows: a guest whose phone is off, the retries,
the phone coming back, the delivery, the lookup by code, and a guest whose acks get lost.

To run the two processes yourself, use two terminals:

```bash
npm start              # server on http://localhost:3000, data in ./data/store.json
npm run start:guest    # simulated guest devices on http://localhost:4000
```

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

# 4. What the server did to deliver it: every attempt, with its result.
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

With Docker instead: `docker compose up --build`, same ports.

Other endpoints: `GET /health`, `GET /metrics`. Every setting is an env variable with a default, see
[`src/config.ts`](src/config.ts). The defaults are short on purpose (an ack is awaited for 3 seconds,
the wait between retries is capped at 30 seconds) so a demo does not take minutes.

The checks I ran before every merge: `npm run typecheck`, `npm run lint`, `npm test`.

## ASSUMPTIONS

The brief lets me define these. I did not send questions to Pentice, so every point here is my own
reading.

1. **The channel is a signed webhook to the guest's device, and the ack is a separate call back.**
   The server POSTs the confirmation to the device. A `200` from the device only means the network
   carried it. The device then calls `POST /acks` with a token from the message. Only that call
   counts as "delivered".
2. **"A guest should never receive the same confirmation twice" means: the guest sees it once.**
   Over an unreliable network the server cannot send exactly once. If an ack is lost, the server
   cannot know the device has the message, so it has to send again. What I guarantee is: the server
   retries until it gets an ack, every retry has the same `messageId`, and the device drops a
   message whose id it already has (and acks it again). So the guest sees one confirmation, even
   when the network carried it five times.
3. **`GET /:code` is public, as the brief shows it, and it masks the guest contact**
   (`a***@example.com`). Whoever holds the code may see the booking, but not who the guest is.
4. **The code is a secret that belongs to the guest.** It is not in the POST response (the brief),
   and also not in the delivery timeline and not in any log line: the request log prints
   `GET /a2b34` as `/[code]`.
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
   failed save changes nothing and a crash never leaves half a file.
10. **One server process.** The file store has no locking between processes.
11. **Errors are JSON with a stable `error` name and the real HTTP status** (`400`, `404`, `409`,
    `413`, `415`, `503`). The booking API adds a `message` for a person to read.
12. **A phone that is off answers `503` before anything else,** also before the signature check.
    This simulates a device that cannot be reached. It is not an auth decision.
13. **Demo timings are short on purpose.** In production the ack timeout and the backoff cap would
    be minutes, not seconds. They are env variables.

## NOT BUILT

| Not built | Why, and what I would do |
|---|---|
| A real database, more than one server instance | The brief says no database. Two processes on one file would overwrite each other. In production: Postgres with a unique index on the code and on the reservation, and `SELECT ... FOR UPDATE SKIP LOCKED` (or a queue) so several workers can claim deliveries. |
| Rate limit on `GET /:code` | There are about 60 million codes and no limit, so codes can be scanned. I would add a per-IP limit and a longer code. |
| Auth on `POST /bookings` | The brief does not ask for it. A real booking system would call this with a service key. |
| A real channel (email, SMS, push) | The brief says to simulate it. The sender is one small file (`src/delivery/channel.ts`), a real provider would replace it. |
| A second channel when a guest stays unreachable | The server retries forever on one channel. After the `stuck` flag I would fall back to SMS or email, or page a person. |
| More than one device per guest | One contact is one device here. With several, the ack of any one would count. |
| A masked code for support staff | The timeline shows no code at all. Support may need the last two characters to help a guest. |
| An index for the dispatcher | Each tick reads every delivery to find ack timeouts, and each write saves the whole file. Fine for a demo, O(n) at scale. A database does this with an indexed query on expired leases. |
| A gap in the "device is back online" shortcut | When a device says it is online, the server retries its waiting deliveries at once. If that call lands while a send to the same device is still open and about to fail, that one delivery misses the shortcut and waits one more backoff. The next retry still delivers it. Found by the code review, left as it is. |
| Code expiry, cancelling a booking | Not in the brief. Both are a new state on the delivery and one check in the dispatcher. |
| A metrics backend | `/metrics` is plain JSON. Prometheus format and alerts on `stuck` would be next. |
| Phone layout polish on the device page | On a phone the last table column needs a small sideways scroll. |

## AI LOG

AI wrote almost all of the code. My part was the design before any code, a decision on every place
where the build left my plan, and the review. The full log, written while working, is
[AI_LOG.md](AI_LOG.md). This is the short version.

**How I set it up**

| Role | Tool | What it did |
|---|---|---|
| Orchestrator | Claude Code (Claude Fable 5.2) | Wrote the shared types and the protocol document first, then one written brief per task. Reviewed every diff, ran the checks itself, committed. |
| Implementers | Claude Code with Claude Opus 5.5 (bookings and store, delivery engine, health, metrics, demo), Claude Sonnet 5.5 (device page), Codex CLI (device simulator) | One bounded task each, in a separate session that sees only the brief. They never commit. |
| Reviewers | Claude Opus 5.5 and Codex, as a debate | One model looks for problems, the other argues against them and adds its own, the first makes the final call. Posted on every pull request, twice. |
| UI tester | Claude Sonnet 5.5 driving Playwright | Opened the device page in a real browser, recorded the walk-through. |

The two implementers that built the two sides of the wire (server and device) never saw each
other's code. They both worked from `docs/PROTOCOL.md`. The first end to end run passed, which told
me the contract was good enough.

**Where I overruled the AI**

- It compared guests exactly, so `Ana@x.com` against `ana@x.com` was "another guest" and got a
  `409`. I changed it to ignore case, for names too.
- It turned every client error into a `400`. I kept one error shape but the real status.
- On shutdown it closed the HTTP server first and called a lost ack "safe, because it is sent
  again". I turned the order around: stop sending, wait a short time for the last acks, then close.
- It left the "device is online" call unsigned, with the reason that it can only cause an early
  retry. Now it is signed like every other call from the device.
- It argued that the atomic claim in the store makes an overlap guard on the tick useless. True for
  correctness. I added the guard anyway: a skipped tick is cheaper than a useless one.

**Where the AI was wrong and nobody had asked**

- The device view returned the ack token of every message, because the simulator copied the whole
  incoming message into its inbox. No reviewer and no test caught it. I saw it in the output of the
  first real demo run. The test now lists the exact fields.
- The request log printed the URL, and the URL of `GET /:code` is the code. One implementer caught
  that and hid it. Then three review rounds found three more ways around the same 10-line function
  (a trailing slash, a percent-encoded code, an absolute URL). The idea was right from the start,
  the edge cases were not.
- A guest contact longer than 100 characters got a `414` from the simulator on every try, so that
  guest would never be delivered. Found by the implementer of the other side.
- The device page was written by a model that never opened a browser, and it said so. The Playwright
  pass found the inbox table wider than its card, with the resend counter and the timeline link
  hidden.
- The review tool itself crashed once: one model used a category name the tool does not know, and
  nothing was posted. The findings were still in its cache. Two of them were real bugs.

**Where the AI was right against my plan**

- My plan did not say how the device gets the ack token. The protocol now carries it inside the
  message, made with a second secret that only the server has.
- My plan showed the whole delivery record in the timeline, code included. That gives the code to
  the booking caller with one extra call. The timeline now has no code.

**What I do not trust it with**

"All tests pass." The implementer sessions run in a sandbox that cannot open a port, so they could
not run their own end to end tests, and they said so. Every check was run again outside the sandbox
before a commit, and the 11 QA scenarios run against real processes with curl.

Cost of the Claude implementer sessions: about USD 9 for 33 minutes of machine time.

## TIME SPENT

About 3 hours and 6 minutes in total, inside the 4-hour box.

| When | Start | End | Minutes |
|---|---|---|---|
| Before session 1: reading the brief, writing the design plan | 2026-12-20 17:43 | 18:52 | about 70 |
| Session 1: everything in this repository | 2026-12-20 19:04 | 21:02 | 116 |
| Total | | | about 186 |

The session times come from `date` on my machine, logged as I went in [TIME_LOG.md](TIME_LOG.md).
The time before session 1 comes from the timestamps of the email and of my plan file. A 2-minute
wait with no work (20:37 to 20:39) is left out of session 1. The merge of the last pull request and
the tag `v1.0` came right after 21:02 and are not counted.

What the 116 minutes of session 1 went into:

| What | Minutes |
|---|---|
| Setup: repo, tooling, shared types, the protocol document | 7 |
| Core (bookings API, store, device simulator), built by two AI sessions in parallel, and the review of both | 10 |
| My read of the core diff and my decisions on it | 18 |
| Delivery engine built by an AI session. Meanwhile: fixes from my read, two review rounds and the merge of PR 1 | 16 |
| Review of the delivery engine | 2 |
| My read of the delivery engine and my decisions on it | 14 |
| PR 2 opened, three changes from my read, the extras built in parallel, QA scripts written | 7 |
| Code reviews and their fixes, QA dry run, browser test (two passes) with page fixes, Docker run, first drafts of the docs | 19 |
| PR 2 merged, PR 3 with two review rounds, final QA run, README, design page, QA page | 10 |
| My read of PR 3, then PR 3 merged, PR 4 opened and reviewed | 6 |
| My read of the README, the design page, the QA page and my defense notes. Meanwhile a fresh clone from GitHub ran HOW TO RUN | 7 |

One thing to read this number honestly: several AI sessions worked at the same time, and reviews
ran in the background while I read diffs. So this is my wall-clock time, not the sum of what the
machines did.

## DESIGN

[docs/DESIGN.md](docs/DESIGN.md): one page, two diagrams, nine decisions with the reason for each.

[docs/PROTOCOL.md](docs/PROTOCOL.md): every endpoint, the message format, the states, how the
simulated device behaves.

## QA

[docs/QA.md](docs/QA.md): 11 backend scenarios run against real processes with curl (happy path,
offline, lost ack, slow ack, duplicate ack, idempotent POST, concurrent POST, bad input, bad
signature, restart with `kill -9`, chaos with 50 bookings), plus a recorded walk through the device
page in a real browser.
