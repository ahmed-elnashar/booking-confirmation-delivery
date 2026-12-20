# QA

Three layers: automated tests, scenarios against real processes, and a walk through the device
page in a real browser. This page is the index. The raw evidence (logs, raw `curl` output, the
video, the Playwright trace) is kept outside the repository to keep it small.

## 1. Automated tests

`npm test`: 231 tests, all green, about 10 seconds. They also run in CI on every pull request.

| Level | Files | Tests | What it covers |
|---|---|---|---|
| `test/unit` | 8 | 120 | One module at a time: code generator, store, backoff, signing, dispatcher with a fake clock and a fake channel. |
| `test/integration` | 7 | 78 | The HTTP API of the server in one process, without sockets. |
| `test/guest-sim` | 2 | 22 | The simulated device and its page. |
| `test/e2e` | 2 | 11 | Server and simulator on real sockets, short real timings, no fake timers. |

## 2. Backend scenarios against real processes

Each scenario starts a fresh server and a fresh device simulator as two real processes, talks to
them only with `curl`, and checks what it sees. The verdict is written by the checks, not by hand.
Last run: commit `35603c5`, 2026-12-20 20:45:55 EET. Result: 11 of 11 PASS.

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
| deliveredAt did not change on the repeats | `2026-12-20T18:46:21.683Z` | `2026-12-20T18:46:21.683Z` | PASS |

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

## 3. The device page in a real browser

The page at `http://localhost:4000` was driven with Playwright in Chromium at 1440x900: first a
rehearsal with a trace, then a recorded pass at human speed (98 seconds), with a screenshot after
each step. Short timings, in-memory store, fresh processes.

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

## 4. What QA found

Found by running the real thing, after the unit tests and two code reviews were green.

| Found by | What | Outcome |
|---|---|---|
| Reading the output of the first `npm run demo` | The device view returned the ack token of each message | Fixed, with a test that lists the exact fields |
| Browser pass 1 | The inbox table was 779 px wide in a 552 px card, so the resend counter and the timeline link were hidden | Fixed: one card per row |
| Browser pass 1 | Every page load asked for `/favicon.ico` and got a `404` | Fixed |
| Browser pass 2 | On a phone the page was 13 px wider than the screen | Fixed, measured again: 393 px on a 393 px screen |
| Browser pass 2 | On a phone the last table column needs a small sideways scroll | Left as it is, listed under NOT BUILT |
| Backend run 2 | The chaos scenario reported 1 of 50 bookings not delivered | My QA script was wrong, not the server: a quoting mistake sent a broken body, so the devices were never switched back to `online`. One stayed `offline`, and the server did what it should (71 attempts, `stuck` flag, still retrying). The helper now checks its own HTTP status, and the scenario checks that all devices are online at the end |
| `docker compose up --build` | Nothing wrong: a booking was delivered, the page was served, and the data was still there after a restart of the server container | Run once by hand, not part of CI |
