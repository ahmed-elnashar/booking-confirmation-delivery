# QA

Four layers: automated tests, scenarios against real processes, a chaos run with numbers, and
walks through the two pages in a real browser. This page is the index. The raw evidence (logs, raw `curl` output, the
video, the Playwright trace) is kept outside the repository to keep it small.

## 1. Automated tests

`npm test`: 370 tests, all green, about 10 seconds, when a Postgres is at hand
(`TEST_DATABASE_URL`). Without one it is 341: the 29 tests of the Postgres store are skipped, the
rest is the same. CI runs two jobs on every pull request: the default one with the `pg` package
deleted, and an optional one with a Postgres service, which fails if any test is skipped.
The server does not start without its secrets, so every scenario below runs with random ones.

| Level | Files | Tests | What it covers |
|---|---|---|---|
| `test/unit` | 13 | 212 | One module at a time: code generator, store, backoff, signing, dispatcher with a fake clock and a fake channel. |
| `test/integration` | 10 | 124 | The HTTP API of the server in one process, without sockets. |
| `test/guest-sim` | 2 | 22 | The simulated device and its page. |
| `test/e2e` | 3 | 12 | Server and simulator on real sockets, short real timings, no fake timers. |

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
