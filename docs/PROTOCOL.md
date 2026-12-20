# Protocol

Two processes talk over HTTP with JSON bodies:

- **server** (port 3000): takes bookings, keeps them, delivers the confirmation, receives acks.
- **guest-sim** (port 4000): simulated guest devices. One device per guest contact.

Nothing leaves the machine. The types behind this document are in `src/types.ts`.

Every call from a device to the server is authenticated with an HMAC. `POST /acks` carries the ack
token, which only the server can make and only a receiver of the message has.
`POST /devices/:guest/online` carries a signature made with the shared webhook secret.

## 1. Server API

### POST /bookings

Request: `{ "reservationId": "R123", "guest": "ana@example.com" }`

- `reservationId`: 1 to 64 characters from `A-Z a-z 0-9 _ -`.
- `guest`: not empty, at most 254 characters, spaces around it are removed.

| Case | Status | Body |
|---|---|---|
| New reservation | `202` | `{ "reservationId", "status": "pending_delivery", "links": { "delivery": "/bookings/R123/delivery" } }` |
| Same reservationId and same guest again | `200` | same shape, `status` is `pending_delivery` or `delivered` |
| Same reservationId, different guest | `409` | `{ "error": "reservation_conflict", "message" }` |
| Bad input | `400` | `{ "error": "invalid_request", "message" }` |
| Body larger than 1 MiB | `413` | `{ "error": "payload_too_large", "message" }` |
| Content type is not JSON or text | `415` | `{ "error": "unsupported_media_type", "message" }` |
| No free code after 10 tries | `503` | `{ "error": "code_generation_failed", "message" }` |

"Same guest" means equal ignoring case, after trimming: `Ana@x.com` is `ana@x.com`, and `ana silva`
is `Ana Silva`. The booking keeps the contact it was first made with.

Every error has the same shape, `{ "error", "message" }`, and keeps its real HTTP status.

The confirmation code is **never** in any of these responses.

### GET /:code

The code is lowercased first, so `A2B34` finds `a2b34`.

| Case | Status | Body |
|---|---|---|
| Found | `200` | `{ "confirmationCode", "reservationId", "guest", "createdAt", "delivery": { "status", "attempts", "deliveredAt" } }` |
| Not 5 characters of `a-z 0-9` | `400` | `{ "error": "invalid_code", "message" }` |
| Unknown code | `404` | `{ "error": "not_found", "message" }` |

- `guest` is masked: `ana@example.com` becomes `a***@example.com`, anything without `@` becomes its
  first character plus `***`.
- **Limit on failed lookups.** Every `404` of this route (a well formed code that no booking has)
  counts as a miss for the caller's IP address. After `LOOKUP_MISS_LIMIT` misses (default 10) inside
  one window of `LOOKUP_MISS_WINDOW_MS` (default 60 s, starting at the first miss), every lookup
  from that IP, right code or not, gets `429` `{ "error": "too_many_requests", "message" }` with a
  `Retry-After` header in seconds, until the window ends. `LOOKUP_MISS_LIMIT=0` turns it off.
  - A lookup that finds a booking never counts.
  - A badly formed code (`400`) never counts: it cannot be a guess that finds a booking, and a
    browser that opens a code URL also asks for `/favicon.ico`, which is such a request.
  - The counters live in memory, per process, keyed by the address of the connection. Behind a
    reverse proxy that is the proxy's address.
  - Requests sent at the same moment from one address may overshoot the limit by the number that
    are in flight.
- `delivery.status` is `PENDING`, `IN_FLIGHT` or `DELIVERED`.

### GET /bookings/:reservationId/delivery

The delivery timeline of one booking. `404` if the reservation is unknown.

`200`: `{ "reservationId", "messageId", "status", "attempts", "stuck", "createdAt", "deliveredAt",
"nextAttemptAt", "history": [ { "attempt", "sentAt", "outcome", "httpStatus", "latencyMs", "error" } ] }`

All times are ISO 8601 strings. `nextAttemptAt` is `null` once the delivery is DELIVERED. `history`
holds the last 50 attempts: retries never stop, so the list is capped.

The confirmation code is **not** in this response. The route has no access check: whoever knows the
reservation id can read it, which in practice is the system that made the booking. The code must
only reach the guest.

### POST /acks

Called by the device after it received a message.

Request: `{ "messageId": "...", "ackToken": "..." }`

| Case | Status |
|---|---|
| Token is right, delivery was PENDING or IN_FLIGHT | `204`, the delivery becomes DELIVERED |
| Token is right, delivery was already DELIVERED | `204`, nothing changes |
| Token is wrong or missing | `401` `{ "error": "invalid_ack_token" }` |
| Token is right but the message is unknown | `404` `{ "error": "not_found" }` |
| Bad body | `400` `{ "error": "invalid_request", "message" }` |

A late ack (the retry timer already fired) is accepted like any other.

### POST /devices/:guest/online

Called by the device when it comes back online. Every `PENDING` delivery of that guest becomes due
now, so it does not wait for the rest of its backoff. For a delivery of that guest with a send open
(`IN_FLIGHT`), the server remembers the call: if that send fails or gets no ack, the retry is due at
once instead of after a backoff. This happens one time, a later failed send backs off as usual.

Request: `{ "guest": "ana@example.com", "sentAt": "2026-12-20T17:00:00.000Z" }`

Headers: `Content-Type: application/json`, `X-Signature: sha256=<hex HMAC-SHA256 of the raw body, key WEBHOOK_SECRET>`,
the same signing as the confirmation message in section 2.

| Case | Status |
|---|---|
| Signature is right and `guest` in the body equals `:guest` | `204`, also for an unknown guest |
| Signature missing or wrong, body is not JSON, or `guest` is not `:guest` | `401` `{ "error": "invalid_signature" }`, nothing changes |

The guest check stops one guest's signed call from being replayed for another guest. A replayed call
for the same guest only causes an early retry, and the device drops repeats, so the guest sees
nothing extra.

### GET /health and GET /metrics

- `/health`: `200` `{ "status": "ok" }`.
- `/metrics`: `200` `{ "pending", "inFlight", "delivered", "stuck", "attemptsTotal", "oldestPendingAgeSeconds",
  "timeToDeliveredMs", "attemptsPerDelivery" }`.
  - `timeToDeliveredMs` is `{ "p50", "p95" }` in milliseconds, from `createdAt` to `deliveredAt`, over
    every `DELIVERED` delivery in the store, never negative. `null` when nothing is delivered yet.
  - `attemptsPerDelivery` is `{ "p50", "p95" }`, the number of sends a delivered confirmation needed.
    `null` when nothing is delivered yet.
  - Percentiles use the nearest-rank method: the value at rank `ceil(p / 100 * n)` of the sorted list.

### Ops routes: GET /ops/deliveries and POST /ops/deliveries/:messageId/resend

For a person on call. Both want the header `x-ops-token: <OPS_TOKEN>`. The server does not start
without `OPS_TOKEN` (see "Secrets" below), so the first row only happens when the server is built
in code with an empty token, as some tests do.

| Case | Status | Body |
|---|---|---|
| The server has an empty ops token | `503` | `{ "error": "ops_disabled", "message" }` |
| Header missing or wrong | `401` | `{ "error": "invalid_ops_token", "message" }` |

The token check comes before anything else, also before the store is read.

**`GET /ops/deliveries`** lists the deliveries that are not `DELIVERED`, oldest first.
`?stuck=true` keeps only the ones flagged `stuck`.

`200`: `{ "deliveries": [ { "messageId", "reservationId", "guest", "state", "attempts", "stuck",
"createdAt", "ageSeconds", "nextAttemptAt", "lastAttempt" } ] }`

- `guest` is masked like in `GET /:code`. The confirmation code is never in this response.
- `nextAttemptAt` is an ISO time, or `null` while the delivery is `IN_FLIGHT`.
- `lastAttempt` is `{ "attempt", "sentAt", "outcome", "httpStatus", "error" }` or `null` before the
  first send.

**`POST /ops/deliveries/:messageId/resend`** asks for one more send now, without waiting for the
backoff. It never makes a new message: same `messageId`, same code, and `attempts` and `stuck` are
not reset. So a device that already has the message drops the repeat, and calling this twice does
no harm.

| State of the delivery | Status | Body |
|---|---|---|
| `PENDING` | `202` | `{ "messageId", "state": "PENDING", "resent": true }`, `nextAttemptAt` is now |
| `IN_FLIGHT` (a send is open, the lease will retry it) | `202` | `{ "messageId", "state": "IN_FLIGHT", "resent": false }`, nothing changes |
| `DELIVERED` | `409` | `{ "error": "already_delivered", "message" }`, nothing changes |
| Unknown `messageId` | `404` | `{ "error": "not_found", "message" }` |

The change is a compare-and-set on `PENDING`. If the dispatcher claims the delivery or the ack
arrives in between, the route reads it again and answers by the new state. A `PENDING` delivery
that is already overdue keeps its place in the line. Unknown paths under `/ops/` get the normal
`404` without a token check.

### Ops console: GET /console and its routes

**`GET /console`** is open: `200`, `text/html; charset=utf-8`, `cache-control: no-store`. A static
page that holds no data and no secret. The person on call types the token into it, the page keeps
it in memory only and sends it as `x-ops-token` on every `/ops/*` call. It does not count as a
failed lookup of `GET /:code`.

The routes below want the token, with the same `503` and `401` answers as above.

**`GET /ops/deliveries?all=true`** also lists `DELIVERED` deliveries, newest first, at most 50.
`?limit=` changes that, up to 200 (a larger value counts as 200, a bad one as 50). Same items as
without `all`. `?stuck=true` still filters.

**`GET /ops/deliveries/:messageId`**: `200` `{ "messageId", "reservationId", "guest", "state",
"attempts", "stuck", "nextAttemptAt", "leaseUntil", "createdAt", "deliveredAt", "history",
"device" }`, or `404` `{ "error": "not_found", "message" }`.

- `guest` is masked. No confirmation code.
- `nextAttemptAt` is an ISO time while `PENDING`, else `null`. `leaseUntil` is an ISO time while
  `IN_FLIGHT`, else `null`.
- `history` items are `{ "attempt", "sentAt", "outcome", "httpStatus", "latencyMs", "error" }`.
- `device` is `{ "mode", "received", "displayed" }` for this message, read by the server from
  `GET {GUEST_BASE_URL}/devices/{guest}` with a 1 s timeout: `received` is how often the device got
  it, `displayed` is `1` once it is shown, else `0`. `null` when the simulator cannot be reached.
  The device inbox is never passed on.

**`POST /ops/devices/mode`** with `{ "guest": "<contact>", "mode": "online" | "offline" }` calls
`PUT {GUEST_BASE_URL}/devices/{guest}/mode`. `200` `{ "guest": "<masked>", "mode" }`, `400`
`{ "error": "invalid_request", "message" }` for a bad body, `502` `{ "error": "device_unreachable" }`
when the simulator fails or does not answer. It exists only because the device is simulated: a
real guest device has no switch the server could flip.

**`GET /ops/events`**: `200` `text/event-stream`. First every buffered event (the last 200), then
each new one, as `data: <json>\n\n`. A comment line `: heartbeat` every 15 s. One event is
`{ "id", "time", "level", "msg" }` plus any of `reservationId`, `messageId`, `attempts`, `delayMs`,
`outcome`, `httpStatus`, `method`, `url`, `statusCode`, and nothing else. Each event is a copy of
one server log line, made by copying only those fields; `url` is redacted like in the request log.
So a code or a guest contact cannot reach the stream. Read it with `fetch`, not `EventSource`,
which cannot send the token header. Open streams end when the server shuts down.

## 2. Server to device: the confirmation message

`POST {GUEST_BASE_URL}/devices/{guest, URL-encoded}/inbox`

Headers: `Content-Type: application/json`, `X-Signature: sha256=<hex HMAC-SHA256 of the raw body, key WEBHOOK_SECRET>`

Body:

```json
{
  "messageId": "2f0c...",
  "confirmationCode": "a2b34",
  "reservationId": "R123",
  "attempt": 1,
  "sentAt": "2026-12-20T17:00:00.000Z",
  "ackToken": "9b1e..."
}
```

- `messageId` is the same on every retry of the same booking. `attempt` and `sentAt` change.
- `ackToken` is `hex HMAC-SHA256("ack:" + messageId, key ACK_SECRET)`. Only the server can make it,
  and it only travels inside the message. So the server accepts an ack only for a message it sent,
  from someone who received it. `ACK_SECRET` is not shared with the device.
- A `2xx` answer means only that the network carried the message. It is **not** the ack.
- Any other answer, or no answer inside `SEND_TIMEOUT_MS`, counts as a failed send.

### Secrets

| Variable | Used for |
|---|---|
| `WEBHOOK_SECRET` | Signs the server's messages to a device and the device's "I am online" call. The server and the simulator must have the same value. |
| `ACK_SECRET` | Makes the ack token. Only the server has it. |
| `OPS_TOKEN` | The `x-ops-token` header of the ops routes and the console. |

The server exits at start if one of the three is missing, and the simulator if `WEBHOOK_SECRET` is
missing. `DEV_SECRETS=1` allows the known demo values (`dev-webhook-secret`, `dev-ack-secret`,
`dev-ops-token`) for a run on one machine. Without that flag those three values are refused too.
One `WEBHOOK_SECRET` is shared by every device and both directions, and a signed call carries no
check of its age (see [NOT-BUILT.md](NOT-BUILT.md)).

## 3. Delivery states

```
PENDING --claim--> IN_FLIGHT --ack--> DELIVERED
   ^                   |
   +--- send failed ---+   (at once, next try after the backoff)
   +--- ack timeout ---+   (when leaseUntil passes, next try after the backoff)

PENDING --late ack--> DELIVERED
```

- Backoff with full jitter: the wait is a random value between 0 and
  `min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2^(attempts - 1))`.
- The server never gives up. After `ALERT_AFTER_ATTEMPTS` sends the delivery is flagged `stuck`
  and a warning is logged, and the retries go on. The ack clears the flag.

### Shutdown

On `SIGINT` or `SIGTERM` the server stops in this order, so acks for the last sends still land:

1. Stop the dispatcher: no new claims. Wait for the open sends to end.
2. Keep the HTTP server open until no delivery is `IN_FLIGHT` any more. This is the window in which
   the acks for the last sends arrive.
3. Close the HTTP server, then close the store.

Steps 1 and 2 share one budget, `SHUTDOWN_GRACE_MS` (default 3000). When it runs out the server goes
on to step 3. A second signal during a shutdown does not start another one.

If the process is killed, or the grace time runs out, nothing is lost. The delivery is still in the
store, the next start sends it again, and the device drops the repeat.

## 4. Device (guest-sim) behaviour

When a message arrives at `POST /devices/:guest/inbox`:

1. If the device is unreachable right now (`offline`, or `flaky` and this request is dropped): `503`.
   Nothing is checked or stored, like a phone that is switched off. This simulates a device that
   cannot be reached, it is not an auth decision, so it comes before the signature check.
2. Bad or missing signature: `401`, nothing is stored.
3. Then the device mode decides:

| Mode | Answer | Stores the message | Sends the ack |
|---|---|---|---|
| `online` | `200` | yes | yes, right after answering |
| `offline` | `503` | no | no |
| `flaky` | with probability `dropRate` like `offline`, else like `online` | | |
| `lose-ack` | `200` | yes | never |
| `slow-ack` | `200` | yes | after `slowAckMs` |

4. Storing drops repeats: a `messageId` the device already has is **not shown again**. The device
   counts it in `received`, leaves `displayed` as it is, and still acks it (by the mode rules).

So: `received` = every arrival that was stored or matched a stored message, `displayed` = unique
messages. The guest "sees" a confirmation exactly once when `displayed` counts it once.

A device must remember the `messageId`s it has seen for as long as the server may retry. The
simulator keeps them in memory only, so a restart of the simulator forgets them. A message that is
not valid JSON with the fields above is answered `400` after the signature check.

The simulator also serves a small demo page (`GET /`), its settings (`GET /ui-config`) and
`POST /demo/bookings`, which passes a booking on to the server's `POST /bookings` so the page needs
no cross-origin call. None of the three has an access check: the simulator is a test tool.

### Device control API (used by tests, the demo and the UI)

- `GET /devices`: `200` `{ "devices": [ DeviceView ] }`
- `GET /devices/:guest`: `200` DeviceView. A device that was never seen is created in mode `online`.
- `PUT /devices/:guest/mode`: body `{ "mode", "dropRate"?, "slowAckMs"? }`, `200` DeviceView, `400` on
  a bad mode. When the mode changes from `offline` to anything else, the device makes the signed call
  `POST /devices/:guest/online` to the server (best effort, errors are ignored).

DeviceView:

```json
{
  "guest": "ana@example.com",
  "mode": "online",
  "dropRate": 0.5,
  "slowAckMs": 5000,
  "received": 3,
  "displayed": 1,
  "inbox": [
    { "messageId": "2f0c...", "confirmationCode": "a2b34", "reservationId": "R123",
      "firstReceivedAt": "2026-12-20T17:00:00.000Z", "receivedCount": 3, "acksSent": 2 }
  ]
}
```
