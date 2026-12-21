# QA

Four layers: automated tests, scenarios against real processes, a chaos run with numbers, and
walks through the two pages in a real browser. Section 6 is the same four layers for change 1 (SMS
or email, and a contact change). This page is the index. The raw evidence (logs, raw `curl` output, the
video, the Playwright trace) is kept outside the repository to keep it small.

## 1. Automated tests

`npm test`: 474 tests, all green, 12 to 17 seconds, when a Postgres is at hand
(`TEST_DATABASE_URL`). Without one it is 431, in about 11 seconds: the 43 tests of the Postgres
store are skipped, the rest is the same. These are the numbers of the branch `change-1`, code commit `7e1a83a`. On `main` they
were 370 and 341, and section 6 says what the 104 new tests cover. CI runs two jobs on every pull request: the default one with the `pg` package
deleted, and an optional one with a Postgres service, which fails if any test is skipped.
The server does not start without its secrets, so every scenario below runs with random ones.

| Level | Files | Tests | What it covers |
|---|---|---|---|
| `test/unit` | 14 | 274 | One module at a time: code generator, store, backoff, signing, dispatcher with a fake clock and a fake channel. |
| `test/integration` | 12 | 158 | The HTTP API of the server in one process, without sockets. |
| `test/guest-sim` | 2 | 24 | The simulated device and its page. |
| `test/e2e` | 4 | 18 | Server and simulator on real sockets, short real timings, no fake timers. |

## 2. Backend scenarios against real processes

Each scenario starts a fresh server and a fresh device simulator as two real processes, talks to
them only with `curl`, and checks what it sees. The verdict is written by the checks, not by hand.
Last run: commit `e18e58a`, 2026-12-20 23:25:12 EET. Result: 15 of 15 PASS.

| Scenario | Checks | Verdict |
|---|---|---|
| S01 Happy path | 9 | PASS |
| S02 Device offline, then online | 7 | PASS |
| S03 Lost ack | 7 | PASS |
| S04 Slow ack, late ack | 5 | PASS |
| S05 Duplicate ack | 3 | PASS |
| S06 Idempotent POST | 6 | PASS |
| S07 Concurrent POST | 5 | PASS |
| S08 Bad input and 404 | 4 | PASS |
| S09 Bad signature, bad ack token | 4 | PASS |
| S10 Restart in the middle of a delivery | 5 | PASS |
| S11 Chaos, 50 bookings | 8 | PASS |
| S12 Ops: stuck view and manual resend | 20 | PASS |
| S13 Limit on failed lookups | 12 | PASS |
| S14 Device says online while a send is open | 9 | PASS |
| S15 Postgres store: two server processes, one database | 14 | PASS |

### S01 Happy path

POST /bookings answers 202 without the code. The device gets the code out-of-band and acks. GET /:code returns the booking.

| Check | Expected | Got | Result |
|---|---|---|---|
| POST status | `202` | `202` | PASS |
| POST body does not contain the code | `0` | `0` | PASS |
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| attempts | `1` | `1` | PASS |
| code is 5 chars of a-z0-9 | `yes` | `yes` | PASS |
| device displayed | `1` | `1` | PASS |
| GET /:code reservationId | `R123` | `R123` | PASS |
| GET /:code guest is masked | `a***@example.com` | `a***@example.com` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

### S02 Device offline, then online

While the device is offline the server keeps retrying with backoff. When the device comes back, the confirmation is delivered and shown once.

| Check | Expected | Got | Result |
|---|---|---|---|
| not delivered while offline | `yes` | `yes` | PASS |
| retried while offline (attempts > 1) | `yes` | `yes` | PASS |
| nothing shown while offline | `0` | `0` | PASS |
| every offline attempt was rejected with 503 | `503` | `503` | PASS |
| delivery status after coming online | `DELIVERED` | `DELIVERED` | PASS |
| device displayed | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

### S03 Lost ack

The device receives the confirmation but its ack never arrives. The server sends again. The device has it already, so it shows it once only, and acks the repeat. Then the retries stop.

| Check | Expected | Got | Result |
|---|---|---|---|
| device received it more than once before any ack | `yes` | `yes` | PASS |
| device showed it once only, even without ack | `1` | `1` | PASS |
| server did not mark it delivered without an ack | `yes` | `yes` | PASS |
| delivery status after the device acks a repeat | `DELIVERED` | `DELIVERED` | PASS |
| device displayed at the end | `1` | `1` | PASS |
| retries stopped after the ack | `4` | `4` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

### S04 Slow ack, late ack

The device acks after 2.5 s, the server waits 1.5 s. So a retry goes out before the first ack lands. The late ack is accepted, the device shows the confirmation once.

| Check | Expected | Got | Result |
|---|---|---|---|
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| a retry was sent before the ack landed (attempts > 1) | `yes` | `yes` | PASS |
| device received repeats | `yes` | `yes` | PASS |
| device displayed | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

### S05 Duplicate ack

The same valid ack sent again changes nothing: 204 both times, deliveredAt stays the same.

| Check | Expected | Got | Result |
|---|---|---|---|
| all three acks answered 204 | `3` | `3` | PASS |
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| deliveredAt did not change on the repeats | `2026-12-20T21:25:39.696Z` | `2026-12-20T21:25:39.696Z` | PASS |

### S06 Idempotent POST

The same reservation posted again gives 200 and no second code or delivery. Other capitals in the guest still match. Another guest gives 409.

| Check | Expected | Got | Result |
|---|---|---|---|
| statuses in order | `202,200,200,409` | `202,200,200,409` | PASS |
| repeat says delivered | `delivered` | `delivered` | PASS |
| one booking in the store file | `1` | `1` | PASS |
| one delivery in the store file | `1` | `1` | PASS |
| device received it once | `1` | `1` | PASS |
| the other guest got nothing | `0` | `0` | PASS |

### S07 Concurrent POST

20 POSTs for the same reservation at the same moment, with a slow store (up to 30 ms per call). Exactly one creates the booking (202), the others get 200. One code, one delivery.

| Check | Expected | Got | Result |
|---|---|---|---|
| exactly one 202 | `1` | `1` | PASS |
| nineteen 200 | `19` | `19` | PASS |
| one booking in the store file | `1` | `1` | PASS |
| one delivery in the store file | `1` | `1` | PASS |
| device displayed | `1` | `1` | PASS |

### S08 Bad input and 404

Bad requests get a clear 4xx in one JSON shape and never a 500. An uppercase code still finds its booking.

| Check | Expected | Got | Result |
|---|---|---|---|
| statuses in order | `400,400,400,415,400,400,404,404,202,200` | `400,400,400,415,400,400,404,404,202,200` | PASS |
| no 5xx anywhere | `0` | `0` | PASS |
| every error body has error and message | `8` | `8` | PASS |
| uppercase code finds the booking | `R800` | `R800` | PASS |

### S09 Bad signature, bad ack token

The device rejects a message that was not signed by the server. The server rejects an ack without the right token, and the delivery stays undelivered.

| Check | Expected | Got | Result |
|---|---|---|---|
| statuses in order | `401,401,200,202,401,401,401,204` | `401,401,200,202,401,401,401,204` | PASS |
| forged message was not stored | `"received":0,"displayed":0` | `"received":0,"displayed":0` | PASS |
| not delivered after forged acks | `yes` | `yes` | PASS |
| delivered after the real ack | `DELIVERED` | `DELIVERED` | PASS |

### S10 Restart in the middle of a delivery

The server is killed (kill -9) while a confirmation is still undelivered. A new server on the same file picks it up and delivers it. The device shows it once. A booking made before the crash is still found by its code.

| Check | Expected | Got | Result |
|---|---|---|---|
| undelivered before the crash | `yes` | `yes` | PASS |
| delivered after the restart | `DELIVERED` | `DELIVERED` | PASS |
| device displayed | `1` | `1` | PASS |
| booking from before the crash is still found by its code | `R1000` | `R1000` | PASS |
| it is still DELIVERED, not sent again | `1` | `1` | PASS |

### S11 Chaos, 50 bookings

50 bookings for 10 guests while every device changes to a random mode twice a second for 10 seconds, with a slow store. Then all devices go online. Every booking ends DELIVERED and every device shows each confirmation exactly once.

| Check | Expected | Got | Result |
|---|---|---|---|
| all 10 devices are online at the end | `["online"]` | `["online"]` | PASS |
| all 50 delivered | `yes` | `yes` | PASS |
| sum of displayed over all devices | `50` | `50` | PASS |
| every device shows 5 | `5` | `5` | PASS |
| 50 different codes on the devices | `50` | `50` | PASS |
| repeats really happened (received > displayed) | `true` | `true` | PASS |
| 50 unique codes in the store file | `50` | `50` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

### S12 Ops: stuck view and manual resend

A delivery is stuck behind a 10-minute backoff. The ops list shows it without the code. A manual resend sends the same message again at once, and it is delivered. Repeated resends never make the guest see it twice. The routes refuse a missing or wrong token. The server is started with OPS_TOKEN set, a backoff of 10 minutes (BACKOFF_BASE_MS and BACKOFF_CAP_MS 600000) so that nothing is retried by itself during the run, and ALERT_AFTER_ATTEMPTS=1 so that one failed send flags the delivery as stuck.

| Check | Expected | Got | Result |
|---|---|---|---|
| no token | `401` | `401` | PASS |
| wrong token on the list | `401` | `401` | PASS |
| wrong token on resend | `401` | `401` | PASS |
| the stuck delivery is in the list with stuck=true | `1` | `1` | PASS |
| the guest is masked in the list | `a***@example.com` | `a***@example.com` | PASS |
| no item in the list has a confirmationCode field | `false` | `false` | PASS |
| the code is not anywhere in the list body | `0` | `0` | PASS |
| still PENDING 3 s after the device became reachable (no retry by itself) | `PENDING` | `PENDING` | PASS |
| DELIVERED after the manual resend | `DELIVERED` | `DELIVERED` | PASS |
| exactly one more attempt was made | `1` | `1` | PASS |
| same messageId before and after | `5936507a-10a1-4354-b9e2-d8f64511c824` | `5936507a-10a1-4354-b9e2-d8f64511c824` | PASS |
| resend of a delivered message | `409` | `409` | PASS |
| ana's device displayed | `1` | `1` | PASS |
| ben's device received at least 3 more copies after 3 resends | `yes` | `yes` | PASS |
| ben's device still displayed 1 | `1` | `1` | PASS |
| R901 delivered in the end | `DELIVERED` | `DELIVERED` | PASS |
| ben's device displayed 1 at the end | `1` | `1` | PASS |
| nothing left in the ops list | `0` | `0` | PASS |
| unknown messageId | `404` | `404` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

### S13 Limit on failed lookups

After 5 lookups of unknown codes from one address, every lookup from it gets 429 with Retry-After, also for a code that exists. When the window ends the address is free again. Successful lookups and badly formed codes never count. To keep the run short the server is started with LOOKUP_MISS_LIMIT=5 and LOOKUP_MISS_WINDOW_MS=5000. The defaults are 10 misses per 60 seconds.

| Check | Expected | Got | Result |
|---|---|---|---|
| 30 successful lookups all got 200 | `30` | `30` | PASS |
| 10 badly formed codes all got 400 | `10` | `10` | PASS |
| the right code still works after them | `200` | `200` | PASS |
| the 5 misses got their own status | `404 404 404 404 404` | `404 404 404 404 404` | PASS |
| the 6th miss | `429` | `429` | PASS |
| the right code from the blocked address | `429` | `429` | PASS |
| Retry-After is 1 to 5 seconds | `yes` | `yes` | PASS |
| 429 body names the error | `too_many_requests` | `too_many_requests` | PASS |
| 429 body does not contain the code | `0` | `0` | PASS |
| other routes are not limited | `200 200` | `200 200` | PASS |
| the right code after the window | `200` | `200` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

### S14 Device says online while a send is open

A send is open (the device took the message but its ack was lost) when the device drops off the network, comes back and tells the server it is online. When the wait for the ack ends, the retry goes out at once and not after the backoff. A device that does not call gets the normal backoff. The server is started with a backoff of 10 minutes (BACKOFF_BASE_MS and BACKOFF_CAP_MS 600000) and ACK_TIMEOUT_MS=3000, so a delivery that is delivered within seconds can only have skipped the backoff.

| Check | Expected | Got | Result |
|---|---|---|---|
| R950 had a send open when the device called | `IN_FLIGHT/1` | `IN_FLIGHT/1` | PASS |
| the online call does not cut the open send short | `IN_FLIGHT` | `IN_FLIGHT` | PASS |
| R950 delivered within seconds, with a 10-minute backoff set | `DELIVERED` | `DELIVERED` | PASS |
| R950 needed exactly one retry | `2` | `2` | PASS |
| ana's device displayed | `1` | `1` | PASS |
| ana's device received | `2` | `2` | PASS |
| R951 (no online call) waits out the backoff | `PENDING/1` | `PENDING/1` | PASS |
| ben's device displayed | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

### S15 Postgres store: two server processes, one database

With STORE=pg two server processes share one database, which the file store cannot do. Every message is sent exactly once although two dispatchers look for work, a booking made on one server is found on the other, the same reservation posted to both at once is one booking, and when one process is killed in the middle of a delivery the other one finishes it. Needs a Postgres 17 on 127.0.0.1:55432 (container bcd-pg-test). The scenario makes a fresh database for the run.

| Check | Expected | Got | Result |
|---|---|---|---|
| 40 bookings delivered | `40` | `40` | PASS |
| 40 sends for 40 deliveries: no delivery was claimed by both dispatchers | `40` | `40` | PASS |
| devices received 40 messages | `40` | `40` | PASS |
| devices displayed 40 confirmations | `40` | `40` | PASS |
| a booking made on A is found on B by its code | `200` | `200` | PASS |
| the same reservation posted to A and B at once: one is created (202), the other gets the existing one (200) | `200/202` | `200/202` | PASS |
| it is one booking: 41 deliveries in the database | `41` | `41` | PASS |
| and one message: devices received 41 | `41` | `41` | PASS |
| server B is gone | `000` | `000` | PASS |
| R300 delivered by server A after B was killed | `DELIVERED` | `DELIVERED` | PASS |
| dan's device displayed | `1` | `1` | PASS |
| nothing left pending or in flight | `0/0` | `0/0` | PASS |
| confirmation code never appears in the log of server B | `0` | `0` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |

## 3. Chaos run with numbers

`npm run chaos` starts the server (with the real file store), the dispatcher and the device
simulator in one process on real sockets. First a baseline: 100 bookings with every device
online. Then 500 bookings over 20 seconds while each of 20 devices gets a new random mode
(`online`, `offline`, `flaky`, `lose-ack`, `slow-ack`) every 500 ms. Then every device goes
online, and the run ends with the reconciliation check of the store file against what the
devices show. The output below is one run on a laptop, unedited except that the two port
numbers are removed.

```text
store     FileStore in a fresh temp folder, removed at the end, every write is a real file write
settings  baseline 100, bookings 500, guests 20, seconds 20, seed 1

1. Baseline: 100 bookings, every device online.
   all 100 DELIVERED after 2656 ms

2. Chaos: 500 bookings over 20 s, 20 guests, a new mode every 500 ms.
   129 of 500 bookings not DELIVERED yet when chaos ended
   mode changes: online 165, offline 175, flaky 149, lose-ack 180, slow-ack 131
   schedule fingerprint ffcf9a39 (the same seed gives the same one)

3. Recovery: every device online, waiting up to 120 s.
   all 600 DELIVERED 3140 ms after recovery started

4. Report
                              baseline     chaos
   bookings                        100       500
   delivered                       100       500
   delivery rate %               100.0     100.0
   time to delivered p50 ms        545      2453
   time to delivered p95 ms        743      8442
   time to delivered max ms        772     12796
   attempts p50                      1         2
   attempts p95                      1         5
   attempts max                      1         7
   device messages received        100       706
   device messages displayed       100       500
   reached the stuck alert           0         0
   phase wall clock ms            2656     20178
   undelivered when chaos ended: 129
   recovery wall clock: 3140 ms
   Percentiles use the nearest-rank method: the value at rank ceil(p / 100 * n) of the sorted list.
   The chaos percentiles mostly measure how long this script kept devices unreachable, not the
   speed of the server. The baseline is the number for a healthy network.
   The mode schedule and the slow-ack values come from seed 1. The flaky drops of the devices
   and the backoff jitter of the server stay random, so two runs with one seed still differ a little.

5. Reconcile the store file with the device views
   bookings 600, deliveries 600, pending 0, inFlight 0, delivered 600, stuck 0, awaitingAck 0
   RECONCILE OK: 0 problems

CHAOS OK
```

How to read it:

- **Delivery rate is 100%** in both phases: every booking ended `DELIVERED`, and the devices
  displayed 500 confirmations although they received more than 500 messages. The repeats were
  dropped by message id.
- **The chaos percentiles are not the speed of the server.** They mostly measure how long the
  script kept a phone off or deaf. The baseline is the number for a healthy network.
- **The baseline is slower than it should be, and that is the file store.** Every state change
  rewrites and syncs the whole JSON file, and one delivery is four such writes (booking, claim,
  send result, ack). With 10 bookings in flight they queue behind each other, so the median is
  about half a second. This is the O(n) write listed under NOT BUILT, now with a number on it.
- **Two runs with one seed differ a little:** the mode schedule is seeded, the random drops of a
  `flaky` device and the jitter of the backoff are not.

### The same run on the Postgres store

`CHAOS_STORE=pg npm run chaos`: the same script and the same seed, with `PgStore` in a fresh
Postgres schema (Postgres 17 in Docker on the same laptop). It ended with `CHAOS OK` and
`RECONCILE OK: 0 problems`.

| | File store, healthy | Postgres, healthy | File store, chaos | Postgres, chaos |
|---|---|---|---|---|
| Delivered, % | 100.0 | 100.0 | 100.0 | 100.0 |
| Time to delivered p50, ms | 545 | 265 | 2453 | 1085 |
| Time to delivered p95, ms | 743 | 355 | 8442 | 4558 |
| Attempts p95 | 1 | 1 | 5 | 5 |
| Messages received by devices | 100 | 100 | 706 | 764 |
| Confirmations shown | 100 | 100 | 500 | 500 |

On a healthy network Postgres roughly halves the wait, because a write no longer rewrites the
whole file. It is not ten times faster, and that is expected here: inside one process the
store still runs one call at a time (the same ordering promise as the file store), and one
delivery is still four round trips, each with its own commit. What Postgres really buys is in
scenario S15 above: two server processes on one database.

## 4. The two pages in a real browser

### The device page

The page at `http://localhost:4000` was driven with Playwright in Chromium at 1440x900: first a
rehearsal with a trace, then a recorded pass at human speed (98 seconds), with a screenshot after
each step. Short timings, in-memory store, fresh processes. Recorded on v1.0, before the extras
round. The page has not changed since.

| Step | Expected | Seen | Result |
|---|---|---|---|
| 1. Open the page | Empty state | No devices, "No booking sent yet." | PASS |
| 2. Add `ana@example.com`, switch it to `offline` | Offline badge | Red `offline` badge | PASS |
| 3. Book `R123` for ana | `202`, `pending_delivery`, no code | `202 {"reservationId":"R123","status":"pending_delivery",...}`, no code | PASS |
| 4. Wait 4 seconds | Nothing arrives, the phone is off | received 0, displayed 0 | PASS |
| 5. Switch ana to `online` | One inbox row within about 3 seconds | Row after about 0.8 s with a 5-character code and `R123`, received 1, displayed 1 | PASS |
| 6. Add `ben@example.com` in `lose-ack`, book `R124` | `received` climbs, `displayed` stays 1 | received climbed from 2 to 6, displayed 1 | PASS |
| 7. Switch ben to `online` | At most one more send, then it stops | One send after the switch (attempt 8, acked), nothing after it, displayed 1 | PASS |
| 8. Open the `delivery timeline` link of `R123` | `DELIVERED`, no code in it | `DELIVERED`, no code | PASS |

Console errors and failed requests during the recorded pass: none.

### The ops console

`GET /console`, driven by Playwright in a real browser at 1440x900, with a server and a device
simulator as real processes. One flow: connect with the token, create a booking that is delivered,
switch a second device off, create a booking for it and watch the attempts climb, open its
timeline, switch the device on, see it delivered, try a resend on it.

| Pass | Result |
|---|---|
| 1, before the fixes | All 7 steps could be done, but 3 defects: clicks on a row or on Resend were sometimes lost, the live log held only the console's own polling requests, and the page was 2,452 pixels high |
| 2, after the fixes | 10 of 10 row clicks changed the selection while the row was updating, 5 of 5 Resend clicks sent a request, the live log showed the delivery lines and no polling line, a resend of a delivered message showed `409 already_delivered` next to the button. One defect left: the page was 25 pixels higher than the window |
| 3, after the height fix | Screenshot pass only: the page is exactly 900 pixels high in a 900 pixel window, no scroll in either direction, and the detail panel scrolls inside itself. See [console.png](console.png) |
| 4, after review round 2 | The review found that a second press of Connect started a second poller and a second stream. After the fix, measured with request counting: 5 `GET /metrics` in 5 seconds before and after a second Connect, 2 streams started and the first one ended, each delivery once in the live log, and a wrong token on a later press kept the running session ("The earlier connection is kept") |

### The demo video

[demo/demo.mp4](demo/demo.mp4) (66 seconds, 1440x900) and [demo/demo.gif](demo/demo.gif) are a new
recording of the console on `v1.2`, made after the height fix and the Connect fix. The raw
recording is 69 seconds, driven by Playwright in headless Chromium against a fresh server and a
fresh device simulator. It was then edited:

| Edit | What |
|---|---|
| Dead time removed | Stretches where the picture does not change are cut, with 0.3 seconds kept on each side of a change. They are mostly the pauses where the script took screenshots |
| One wait sped up | The 18 seconds in which the server retries until the delivery is flagged as stuck play 4 times faster, with a "4x" badge |
| Captions | 14 short captions, drawn after the cut and checked frame by frame against the picture |
| One close-up | The last 6.5 seconds are a still of the live log panel, so the text can be read |

What the video shows, in order: a booking delivered on the first try; a phone taken offline, the
retries, and the delivery after the phone is back (received 1, shown 1); a phone that never
confirms, three manual resends (received 4, shown 1); the same delivery flagged as stuck after 10
attempts; the phone fixed and one manual resend that delivers it (received 12, shown 1); the live
log with `/devices/[guest]/online` and `/[code]` where the email and the code would be.

What a viewer should know:

- The browser was headless, so there is no mouse pointer in the picture and the form fields fill
  at once. The captions say what the operator does.
- The phone that never confirms was set to that mode before the recording started, with one call
  to the simulator. The console has no button for it.
- The lookup that puts `/[code]` in the log was sent by the recording script, not typed on screen.
  The script read the code from the simulator and never printed it.
- The close-up still was taken in a second browser session on the same server state, right after
  the recording. The live log refills from the server's buffer, so the lines are the same.
- No numbers on screen were changed. The raw recording is kept outside the repository.

The leak check ran in pass 2, on the text of the whole page at the end: the full guest emails were
not on the page (only masked, like `a***@example.com`), and the confirmation codes read from the
simulator were not on the page. The live log shows the "device is online" call as
`/devices/[guest]/online`.

The first pass also reported two things that were not true (a backoff of 2 minutes, a `200` for a
resend of a delivered message). Both were checked with `curl` against the running server before
any change, and that output was not kept. What is on disk are the browser logs of the passes: 159
retry waits between 51 and 4,915 ms, all under the 5 second cap of the run, and `409
already_delivered` for the resend. The two claims were in the tester's report, not in its evidence
file, which says "the backoff grew far above the 5 s stated".

## 5. What QA found

Found by running the real thing, after the unit tests and two code reviews were green.

| Found by | What | Outcome |
|---|---|---|
| Reading the output of the first `npm run demo` | The device view returned the ack token of each message | Fixed, with a test that lists the exact fields |
| Browser pass 1 | The inbox table was 779 px wide in a 552 px card (numbers from the tester's report; the evidence file on disk is from the re-run), so the resend counter and the timeline link were hidden | Fixed: one card per row |
| Browser pass 1 | Every page load asked for `/favicon.ico` and got a `404` | Fixed |
| Browser pass 2 | On a phone the page was 13 px wider than the screen | Fixed, measured again: 393 px on a 393 px screen |
| Browser pass 2 | On a phone the last table column needs a small sideways scroll | Left as it is, listed under NOT BUILT |
| Backend run 2 | The chaos scenario reported 1 of 50 bookings not delivered | My QA script was wrong, not the server: a quoting mistake sent a broken body, so the devices were never switched back to `online`. One stayed `offline`, and the server did what it should (71 attempts, `stuck` flag, still retrying). The helper now checks its own HTTP status, and the scenario checks that all devices are online at the end |
| `docker compose up --build` | Nothing wrong: a booking was delivered, the page was served, and the data was still there after a restart of the server container | Run once by hand, not part of CI |
| First real run of QA scenario S13 | A browser that opens a code URL also asks for `/favicon.ico`. In the orchestrator's first rule that request counted as a failed lookup, so ten page loads would have locked a guest out | The orchestrator changed its own rule before it shipped: only a well formed code that no booking has counts as a miss |
| First real `npm run chaos` | The report said "flagged stuck: 0" from a flag that the ack clears, so it would always say 0 | Fixed: counted from the number of attempts |
| QA scenario S14, first version | It failed although the fix was in place | The scenario was wrong, not the fix: the simulated device only tells the server it is online when it comes back from `offline`. Corrected. It now passes with the fix and fails on the `v1.1` code |
| First run of the Postgres store tests | 1 of 84 store tests failed: the update callback could change the stored delivery, because its copy shared the `history` array | Fixed with a deep copy. The session that wrote the store could not reach a database, so this was the first time any of its code ran |
| Final review of `v1.2`, run against a real server | With the default secrets, anyone who knows a reservation id could read the message id from the public timeline, make the ack token and send it: booking `202`, forged ack `204`, state `DELIVERED` with no send at all | Fixed: the server and the simulator do not start without their secrets, and the known demo values need `DEV_SECRETS=1`. The scenarios now run with random secrets |
| `docker compose up --build` on the fixed code | Nothing wrong: runs as the `node` user, ports on `127.0.0.1`, a booking was delivered, the ops routes answered `401` without a token and with `dev-ops-token` and `200` with the generated one, and an ack forged with the old default secret got `401` and left the delivery `PENDING` | Run once by hand, not part of CI |
| Final review of `v1.2`, reading the logs of the demo recording | The simulator's own request log prints the guest contact in the path (122 lines in that run). The server's log had none | Not fixed: the simulator stands for the guest's phone. Written under NOT BUILT (an opaque device id) |
| QA scenario S15, first versions | The script hung, then reported `202/200` for two posts of one reservation as a failure | Both were mistakes in the script: it waited on the server processes, not on the two requests, and the protocol says a repeat gets `200`. The server was right |
| `docker compose up --build`, again with the extras, on both stores | Nothing wrong. Default: file store, no database container started. With `STORE=pg` and `--profile pg`: the booking was a row in Postgres and was still found after a restart of the server container | Run by hand, not part of CI |
| First real run of the console's live log | It showed a guest's email, inside the URL of the "device is online" call. The request log had had the same line since PR 2 | Fixed: the URL redaction now hides the contact in that path, for the log and for the stream |
| Browser walk of the console, pass 1 | Lost clicks, a live log full of the console's own polling, a page 2,452 pixels high | All three fixed, then checked in pass 2 |
| Review round 2 on PR 6, then a browser pass | Pressing Connect again started a second poller and a second stream. A mistyped token on a later press emptied the table | Fixed, then measured in a browser (pass 4) |

## 6. Change 1: SMS or email, and a contact change

The tests and the scenarios in this section were measured on code commit `7e1a83a` of the branch
`change-1`. The commits after it change documents only. The two browser passes ran one code commit
earlier, on `802aa15`: the commit between them adds one log line and changes nothing a page shows.

### Automated tests

`npm test` on this branch: 474 tests with a Postgres at hand, 431 without (43 skipped, all of them
for the Postgres store). On `main` it was 370 and 341. Change 1 added 104 tests and changed one
line of one existing test (`test/unit/channel.test.ts`, line 46: the ack token in that test now
carries the number of its send).

| Level | Files | Tests | New | What the new ones cover |
|---|---|---|---|---|
| `test/unit` | 14 | 274 | 62 | The contact rules. The ack token with its send number, and the old format read as send 0. `changeContact` on all three stores (the same 10 cases on each, plus the file and Postgres ones). Backoff and `stuck` after a change. The books check. |
| `test/integration` | 12 | 158 | 34 | The contact change route, the acks after a change (also A, B, A), the cap on ignored acks, the log line for an old send's ack after the delivery is complete, the dispatcher and the "online" call after a change, the read routes and the ops views. One test reads the real log and every ops answer over one long story. |
| `test/guest-sim` | 2 | 24 | 2 | The channel in the inbox item. |
| `test/e2e` | 4 | 18 | 6 | Six stories on real sockets. One has 30 bookings with random device modes and one contact change each, with a fixed seed (`E6_SEED=<number>` tries another). |

Two tests are about one moment in time, and each was checked by breaking the code:

- **An ack and a contact change at the same moment** (I9): 100 rounds, each must end in exactly one
  of the two allowed results. A second test holds the ack route between its read and its write,
  lets a change in, and checks that the ack is then ignored.
- **The contact change decides inside the store write** (I3b): a store whose read methods lie.
  The route must answer from the real state and must not call any read method.

Eleven times I broke the code on purpose and saw a test fail: the ack decision on a value read
before the write, the "online" call without its second look at the guest, the contact change
route in three ways (the compare on a read before the write, the delivered check on a read before
the write, no compare at all), a contact written into a log line, a contact printed in full by the
books check, the books check without the code compare on an old contact's copy, and the log line
for a late old ack in three ways (no second read, a second read every time, a line for every
repeat ack).

### Scenarios against real processes

Same method as section 2: a fresh server and a fresh device simulator as two real processes, `curl`
only, and the verdict is written by the checks. Run: commit `7e1a83a`, 2026-12-21 14:59:20 EET to 15:01:53 EET.
Result: 15 of 15 PASS, 144 of 144 checks.

| Scenario | Checks | Verdict |
|---|---|---|
| C01 SMS booking, happy path | 9 | PASS |
| C02 The old body, unchanged | 10 | PASS |
| C03 Bad contacts | 9 | PASS |
| C04 Change while the old contact is unreachable | 11 | PASS |
| C05 A late ack from the old contact is ignored | 10 | PASS |
| C06 Known limit: the old contact had already shown the code | 10 | PASS |
| C07 A, then B, then A again | 10 | PASS |
| C08 A change after the ack | 10 | PASS |
| C09 The same contact in another spelling | 10 | PASS |
| C10 Acks made by hand, old and new | 11 | PASS |
| C11 Restart after a change | 8 | PASS |
| C12 An ack and a change at the same moment | 4 | PASS |
| C13 A store file made by v1.3 | 10 | PASS |
| C14 Postgres: a contact change with two server processes | 12 | PASS |
| C15 The count of the two-contact case | 10 | PASS |

### C01 SMS booking, happy path

A booking with channel sms and a number typed with spaces is accepted. The number is stored cleaned, the code is delivered once to that device, the inbox item says sms, and the lookup shows the masked number with its channel. A repeat of the same request is answered 200.

| Check | Expected | Got | Result |
|---|---|---|---|
| POST /bookings with channel sms | `202` | `202` | PASS |
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| the device of the cleaned number displayed | `1` | `1` | PASS |
| the device received | `1` | `1` | PASS |
| the inbox item says which channel | `sms` | `sms` | PASS |
| the lookup shows the masked number and the channel | `+***01 sms` | `+***01 sms` | PASS |
| a repeat with the cleaned number is the same contact | `200` | `200` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C02 The old body, unchanged

A booking made with the body from before change 1 (no channel) works as before: 202, delivered once, and no channel key appears in the lookup, in the inbox item or in the stored records.

| Check | Expected | Got | Result |
|---|---|---|---|
| POST /bookings with the old body | `202` | `202` | PASS |
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| device displayed | `1` | `1` | PASS |
| the inbox item has no channel key | `false` | `false` | PASS |
| the timeline has no change 1 keys | `false` | `false` | PASS |
| the stored booking has no channel key | `false` | `false` | PASS |
| the stored delivery has no change 1 keys | `false` | `false` | PASS |
| the store file version is still 1 | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C03 Bad contacts

A contact that is not valid for its channel is refused with 400 and nothing is stored: a number with letters, a national number without the plus, an email without @, an unknown channel. A contact change without a channel is 400. A contact change for an unknown reservation is 404. No answer repeats the contact.

| Check | Expected | Got | Result |
|---|---|---|---|
| sms number with letters | `400` | `400` | PASS |
| sms number without the plus | `400` | `400` | PASS |
| email without @ | `400` | `400` | PASS |
| unknown channel | `400` | `400` | PASS |
| contact change without a channel | `400` | `400` | PASS |
| contact change for an unknown reservation | `404` | `404` | PASS |
| bookings stored | `0` | `0` | PASS |
| error bodies that repeat the contact | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C04 Change while the old contact is unreachable

The old contact (email) is offline, so two sends to it fail. The guest changes to an SMS number. From then on every send goes to the new contact: it is delivered there once, and the old contact gets nothing, also after it comes back online. The timeline says how many sends were made before the change.

| Check | Expected | Got | Result |
|---|---|---|---|
| PUT /bookings/RC0401/contact | `200` | `200` | PASS |
| changed | `true` | `true` | PASS |
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| new contact displayed | `1` | `1` | PASS |
| new contact received | `1` | `1` | PASS |
| old contact received, also after it came back | `0` | `0` | PASS |
| at least 2 sends were made before the change | `yes` | `yes` | PASS |
| exactly one send after the change | `1` | `1` | PASS |
| the lookup shows the new contact, masked | `+***04 sms` | `+***04 sms` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C05 A late ack from the old contact is ignored

The old contact gets the first send and acks it 2.5 s later. In between the guest changes to a new contact, which is offline. The late ack is answered but does not complete the delivery: the timeline counts it (ignoredAcks 1) and the server logs one line. The old contact gets no more sends. When the new contact comes online the code is delivered there.

| Check | Expected | Got | Result |
|---|---|---|---|
| PUT /bookings/RC0501/contact | `200` | `200` | PASS |
| not delivered by the old contact's ack | `yes` | `yes` | PASS |
| ignoredAcks in the timeline | `1` | `1` | PASS |
| log lines 'ack from an old contact ignored' | `1` | `1` | PASS |
| old contact received, no send after the change | `1` | `1` | PASS |
| delivered after the new contact came online | `DELIVERED` | `DELIVERED` | PASS |
| new contact displayed | `1` | `1` | PASS |
| old contact received at the end | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C06 Known limit: the old contact had already shown the code

This scenario shows a limit, it does not hide it. The old contact shows the code but its ack is lost. Then the guest changes the contact. The server cannot know the code was already shown, so the new contact gets it too: the guest sees it on both, 2 in total, and the scenario expects 2. The delivery is completed by the new contact only.

| Check | Expected | Got | Result |
|---|---|---|---|
| PUT /bookings/RC0601/contact | `200` | `200` | PASS |
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| old contact displayed (before the change) | `1` | `1` | PASS |
| new contact displayed | `1` | `1` | PASS |
| the guest saw the code this many times (the limit) | `2` | `2` | PASS |
| same code on both | `yes` | `yes` | PASS |
| old contact got no send after the change | `1` | `1` | PASS |
| the timeline says sends were made before the change | `yes` | `yes` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C07 A, then B, then A again

Contact A shows the code but its ack is lost. The guest changes to B, which is offline, then back to A. The message id never changes, so when the send after the change back reaches A, A's device knows the message and does not show it again. A displays it once, B gets nothing, and the ack of that last send completes the delivery.

| Check | Expected | Got | Result |
|---|---|---|---|
| first change, A to B | `200` | `200` | PASS |
| second change, B back to A | `200` | `200` | PASS |
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| A displayed | `1` | `1` | PASS |
| A received the message again after the change back (received > 1) | `yes` | `yes` | PASS |
| B received | `0` | `0` | PASS |
| the message id is the same as at the start | `6a56be67-dafd-484e-9bfe-23c114674adb` | `6a56be67-dafd-484e-9bfe-23c114674adb` | PASS |
| A holds one message | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C08 A change after the ack

The code is already acknowledged. A change to another contact is refused with 409 already_delivered, nothing is sent to the other contact, and the booking keeps its contact. A change to the contact the booking already has is answered 200 with changed false.

| Check | Expected | Got | Result |
|---|---|---|---|
| change to another contact after the ack | `409` | `409` | PASS |
| error | `already_delivered` | `already_delivered` | PASS |
| change to the same contact after the ack | `200` | `200` | PASS |
| changed | `false` | `false` | PASS |
| status in that answer | `delivered` | `delivered` | PASS |
| the other contact received | `0` | `0` | PASS |
| the booking keeps its contact | `a***@example.com` | `a***@example.com` | PASS |
| A received | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C09 The same contact in another spelling

A contact change to the number the booking already has, typed with spaces, is not a change: 200 with changed false, nothing is written, and the delivery goes on as it was. Same for an email in other capitals.

| Check | Expected | Got | Result |
|---|---|---|---|
| sms: PUT with the same number, typed with spaces and brackets | `200` | `200` | PASS |
| sms: changed | `false` | `false` | PASS |
| email: PUT with the same address in other capitals | `200` | `200` | PASS |
| email: changed | `false` | `false` | PASS |
| sms: no contact change was recorded | `false` | `false` | PASS |
| email: no contact change was recorded | `false` | `false` | PASS |
| sms: delivered to the same device | `1` | `1` | PASS |
| email: delivered to the same device | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C10 Acks made by hand, old and new

After a contact change, an ack for a send made before the change does not complete the delivery, whatever its format: the token from before change 1 (no send number) and the numbered token of send 1 are both answered 204 and counted. A wrong token is 401 and is not counted. The numbered token of a send made after the change completes the delivery.

| Check | Expected | Got | Result |
|---|---|---|---|
| old-format token after the change | `204` | `204` | PASS |
| it did not complete the delivery | `yes` | `yes` | PASS |
| ignoredAcks after it | `1` | `1` | PASS |
| wrong token | `401` | `401` | PASS |
| ignoredAcks after the wrong token | `1` | `1` | PASS |
| numbered token of a send made before the change | `204` | `204` | PASS |
| it did not complete the delivery either | `yes` | `yes` | PASS |
| ignoredAcks after it | `2` | `2` | PASS |
| numbered token of a send made after the change | `204` | `204` | PASS |
| that one completes the delivery | `DELIVERED` | `DELIVERED` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C11 Restart after a change

The contact is changed while nothing can be delivered, then the server is killed (kill -9). The change is in the store file. A new server on the same file sends to the new contact only: it is delivered there once and the old contact gets nothing.

| Check | Expected | Got | Result |
|---|---|---|---|
| PUT /bookings/RC1101/contact before the crash | `200` | `200` | PASS |
| the store file holds the new contact for the booking and the delivery | `true` | `true` | PASS |
| delivered after the restart | `DELIVERED` | `DELIVERED` | PASS |
| new contact displayed | `1` | `1` | PASS |
| new contact received | `1` | `1` | PASS |
| old contact received | `0` | `0` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C12 An ack and a change at the same moment

20 rounds on real processes. In each round the old contact acks 400 ms after it got the message, and a contact change is fired around the same time. Each round must end in exactly one of two results. Ack first: delivered, and the change is refused with 409. Change first: the change is 200, the ack is ignored and counted, and the delivery is not completed by it. No round may end any other way. The exact proof of the rule is the automated test; this is the same thing over real HTTP.

| Check | Expected | Got | Result |
|---|---|---|---|
| rounds that ended in a result that is not allowed | `0` | `0` | PASS |
| rounds in total | `20` | `20` | PASS |
| delivered equals the rounds the ack won | `6` | `6` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

In this run: the ack came first in 6 rounds, the change came first in 14, and 0 rounds ended any
other way. The split depends on timing and differs from run to run. The rule is that the last
number is 0. The exact proof is the automated test with 100 rounds (I9).

### C13 A store file made by v1.3

The server starts on a store file that the version before change 1 wrote (from scenario S14: one delivered booking, one pending). The old booking is still found by its code. The pending one gets a contact change and is delivered to the new contact. The check of the books says the file adds up, and its version is still 1.

| Check | Expected | Got | Result |
|---|---|---|---|
| the server starts on the old file and finds the old booking by its code | `200` | `200` | PASS |
| PUT on the pending booking | `200` | `200` | PASS |
| changed | `true` | `true` | PASS |
| delivery status | `DELIVERED` | `DELIVERED` | PASS |
| new contact displayed | `1` | `1` | PASS |
| sends made before the change are counted from the old file | `yes` | `yes` | PASS |
| the check of the books on the file after the run (exit code) | `0` | `0` | PASS |
| the file version | `1` | `1` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C14 Postgres: a contact change with two server processes

Two server processes share one Postgres database, and both dispatchers run. Part 1: 6 bookings whose contact is offline, each changed through the server that did not take the booking. Every one is delivered once to its new contact, the old contacts get nothing, and both servers show the same contact. Part 2: the change arrives on one server while a send to the old contact is open: the delivery is completed by the new contact only. Needs a Postgres 17 on 127.0.0.1:55432 (container bcd-pg-test). The scenario makes a fresh database for the run.

| Check | Expected | Got | Result |
|---|---|---|---|
| part 1: contact changes answered with changed true | `6` | `6` | PASS |
| part 1: delivered | `7` | `7` | PASS |
| part 1: new contacts that received and displayed exactly once | `6` | `6` | PASS |
| part 1: messages received by the old contacts | `0` | `0` | PASS |
| part 1: bookings for which both servers show the same masked new contact | `6` | `6` | PASS |
| part 2: PUT on server B while server A's send is open | `200` | `200` | PASS |
| part 2: delivery status on A and on B | `DELIVERED/DELIVERED` | `DELIVERED/DELIVERED` | PASS |
| part 2: new contact displayed | `1` | `1` | PASS |
| part 2: old contact got no send after the change | `1` | `1` | PASS |
| confirmation code never appears in server B's log | `0` | `0` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

### C15 The count of the two-contact case

40 bookings. The old contact of each has one of the five device modes, picked from a fixed seed. 400 ms after each booking its contact is changed to a new contact that is online. At the end every booking is delivered, every new contact that got the change shows its message once, and no device shows a message twice. The scenario then counts how often the guest ended with the code on two contacts. That number comes from this script's own mix of modes and its 400 ms wait. It shows that the case is counted. It is not a rate for real guests.

| Check | Expected | Got | Result |
|---|---|---|---|
| delivered | `40` | `40` | PASS |
| changed bookings whose new contact displayed the message exactly once | `26` | `26` | PASS |
| bookings changed after the ack whose other contact got nothing | `14` | `14` | PASS |
| devices whose displayed count differs from their inbox | `0` | `0` | PASS |
| devices that show any message more than once | `0` | `0` | PASS |
| shown on two contacts is not above the number changed | `yes` | `yes` | PASS |
| every delivery with an ignored ack is one that was shown on two contacts | `yes` | `yes` | PASS |
| changed bookings with a slow old contact whose late ack has its log line | `8` | `8` | PASS |
| confirmation code never appears in the server log | `0` | `0` | PASS |
| no full contact appears in the server log | `0` | `0` | PASS |

**How to read the count.** The script forces the case. It puts the old contact of each booking
in one of the five device modes, picked from the fixed seed `20261221`: 7 `flaky`, 5 `lose-ack`, 11 `offline`, 9 `online`, 8 `slow-ack`.
So 31 of the 40 old contacts are in a fault mode. Then it changes every contact 400 ms after its
booking.

- 26 of the 40 changes came before the ack and were accepted. The other 14 came after the ack and
  were refused with `409`.
- **In 13 of those 26 the old contact had already shown the code, so the guest saw it on both.**
  By the mode of the old contact (bookings, changed before the ack, shown on both): `flaky` 7, 2, 0; `lose-ack` 5, 5, 5; `offline` 11, 11, 0; `online` 9, 0, 0; `slow-ack` 8, 8, 8.
  So the 13 are the old contacts that take the message and then lose the ack or ack late.
- Deliveries with a counted ignored ack: 0. The new contact was online and acked first, and an
  ack for an old send that arrives after that is not counted (see [NOT-BUILT.md](NOT-BUILT.md)).
  It is logged: 8 such log lines in this run, for 8 bookings, the ones with a slow old contact.

This is not a rate for real guests. It is what this script produces with its own mix of faults and
its 400 ms wait. It shows that the case exists, that every device still shows a message at most
once, and that the case can be counted.

### The older scenarios, again on this branch

A copy of the 15 scenarios of section 2 (S01 to S15) was run against commit `7e1a83a`, to see that
change 1 broke nothing: 15 of 15 PASS, 118 of 118 checks. The evidence of section 2 itself is
unchanged and still from `e18e58a`.

### The console in a real browser, while a contact changes

The console page was not changed for change 1. This pass checks that it still tells the truth and
leaks nothing. It ran on code commit `802aa15`, one code commit before the last one. A browser (Chromium, driven with Playwright, 1440 by 900) had the console open while
the story of C04 ran with `curl`: a booking by email to a device that is off, then a change to a
phone number. Recorded as a 72.6 second video, with a Playwright trace of the rehearsal.

| Check | Seen |
|---|---|
| The row's masked contact before and after the change | `a***@example.com`, then `+***67` |
| Attempts just before the change, `sendsToOldContacts` after it, attempts at the end | 14, 14, 15: the count goes on, it does not start again |
| The `stuck` flag | Set at attempt 10 while the email device was off. Empty after the change |
| Final state of the row | `DELIVERED` |
| The line in the live log | `contact changed reservationId=R-C1 attempts=14`. No contact, no code, no channel |
| Full email, full phone number (4 spellings) and the code in the page text and the page source | 0 matches each |
| Browser console errors, failed requests | 0 and 0 |
| The devices at the end | The phone: received 1, displayed 1. The old email: received 0 |

Two things the pass did not show, and one it found:

- The change and the delivery were less than a second apart, so there is no frame with the new
  mask and a state that is not yet `DELIVERED`.
- The list of attempts in the detail panel was below the visible part of the panel and was not
  scrolled into view.
- The console shows no channel and neither of the two new counts. That is as built: see
  [NOT-BUILT.md](NOT-BUILT.md).

The tester's report listed six screenshots. Four of them were one and the same image, the final
state. I kept one. Its first two takes of the video had the guest's email in a caption, so it
recorded a third.

### The demo clip of change 1

[docs/demo/change-1.mp4](demo/change-1.mp4), 40.5 seconds, 1440 by 900, and a GIF of it (960 wide,
2.4 MB). Recorded in one take by the same kind of browser session, on code commit `802aa15`, then
cut and captioned by me with the script of the first video. The code commit after it adds one log
line that this take never reaches: all four acks of its email inbox arrive before the delivery is
complete.

What the take did, with the values of that take:

| Step | Seen |
|---|---|
| A booking by email. The email inbox is in `slow-ack` (18 seconds), so no ack arrives in time | The console row `a***@example.com`, attempts 1 to 4 |
| The contact change to a phone number, one `PUT /bookings/R-C1/contact` | The row is `+***67` with attempts 5 at the console's next refresh. `sendsToOldContacts` 4 |
| The simulator page | The phone inbox: displayed 1. The email inbox: received 4 right after the change and 4 at the end, displayed 1 |
| The timeline, while the delivery is still `PENDING` | `ignoredAcks` 1: the email inbox's first late ack |
| The timeline at the end | `DELIVERED`, attempts 12, `ignoredAcks` 4 |
| The console again | `R-C1 +***67 DELIVERED 12` |

How the clip was checked:

- Every frame, at 5 per second (203 frames), was read with text recognition (the macOS Vision
  framework). In the 111 frames of the console and the 47 of the timeline: 0 with the full email, 0
  with the phone number, 0 with the code, 0 with the ops token. As a control, the 45 frames of the
  simulator page have all three, as that page should, and the console frames have the masked forms.
- The recording session searched the page text and source at each console step for the full
  contacts, and I searched for the code after the take: 0 matches.
- I looked at 4 frames of the clip and 4 screenshots of the take at full size.

What is not as it looks:

- The email inbox is in `slow-ack`, not `lose-ack`: an inbox that loses its acks never answers, and
  the clip has to show a late answer.
- The email inbox had already shown the code before the change. So the clip also shows the second
  limit: this guest saw the code in both inboxes.
- The two calls were sent by the recording script, not typed. The caption shows the contact change
  as the `curl` command for the same call, with the number replaced by `<phone>`.
- The two timeline pictures are stills: the screenshots of the take, with two parts of the text
  enlarged. No text was typed into them.
- For about 7 seconds the live log shows the two addresses the server listens on, one of them the
  address of my laptop on my own local network (`192.168.x.x`). The first video shows the same line.

### The branch on github.com

After the push a headless browser opened the pages of the branch on github.com, once with a light
and once with a dark colour scheme. The result was the same in both:

| Page | Seen |
|---|---|
| The README of the branch | The Change 1 section is there. The clip's GIF is loaded (960 by 600, 405 pictures) and links to the mp4. The first video's GIF and the system diagram are loaded. 0 broken images |
| `docs/diagrams.md` | 3 of 3 Mermaid diagrams drawn: one state diagram, two sequence diagrams. No error text |
| `docs/DESIGN.md` | 2 of 2 Mermaid diagrams drawn. No error text |
| The clip files as GitHub serves them | The same bytes as the local files (checksums equal) |

One thing to know: the link on the GIF opens GitHub's page of the mp4 file. GitHub does not play an
mp4 from a repo in the page. It offers the raw file. The first video behaves the same way.

### What QA found in change 1

| Found by | What | Outcome |
|---|---|---|
| Reading the diff of the ack route | Half of the "is this ack for an old send" decision came from a value read before the store write. A contact change between the read and the write would have let the old contact's ack complete the delivery. The session's own tests were green | Fixed: the decision is made only inside the write. A new test holds the route in that window and fails without the fix |
| Reading the diff of the Postgres store | `ALTER TABLE` ran on every start, which locks a live table against every other process | Fixed: only when a column is missing, with a test that a second start sends no `ALTER TABLE` |
| First real run of the Postgres store tests | Nothing wrong: 405 of 405. The session that wrote the SQL could not reach a database, so this was its first run | |
| Reading the first QA scripts | Several scenarios could pass without the behaviour, and a helper removed the dots from every email before it searched the log | All 15 rewritten |
| First real run of the 15 scenarios | All failed | The scripts, not the server: another program on this machine was listening on port 3000 and answered. The scenarios now use their own ports and stop if a port is taken |
| The report of the session that built the routes | The books check printed full contacts in its problem lines. True since `v1.3`, and now a phone number too | Fixed: masked, with a test over every kind of problem that names a device or a guest |
| Debate review before the push | In the books check a copy on an old contact was counted as expected without comparing its code | Fixed: another code there is `device_code_mismatch`, with a test |
| My own evidence run | A clean-up command stopped on a file pattern with no match, so the run did not start and the old results stayed on disk | Noticed because the commit in the results was the old one. Run again |
| Scenario C15 | The slow old contacts acked late, after the new contact had completed the delivery. None of those acks was counted or logged | Fixed in part: such an ack now gets one log line, with two tests, and C15 checks it. It is still not counted. That part is under NOT BUILT |
| The browser pass | Four of its six screenshots were the same image, and the first two takes of its video had the guest's email in a caption | One screenshot kept, third take used |
| Debate review on the pull request | No findings. The main reviewer had no shell, so it read the changed files at the head and not the diff, and it ran nothing | Posted on the pull request. It weighs little. The proof is the runs: CI with 431 and 474 tests, the 30 scenarios, the tests broken on purpose |
