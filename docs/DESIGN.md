# Design

One page. The wire format is in [PROTOCOL.md](PROTOCOL.md).

## The two processes

```mermaid
sequenceDiagram
    participant C as Booking system
    participant S as Server :3000
    participant F as Store (memory + JSON file)
    participant D as Guest device (guest-sim :4000)

    C->>S: POST /bookings { reservationId, guest }
    S->>F: createBooking(booking, delivery) in one write
    S-->>C: 202, no code in the body
    loop every TICK_MS, until acked
        S->>F: claimDue: PENDING -> IN_FLIGHT, lease
        S->>D: signed POST /devices/:guest/inbox { messageId, confirmationCode, ackToken, ... }
        D-->>S: 2xx (only "the network carried it")
    end
    D->>S: POST /acks { messageId, ackToken }
    S->>F: PENDING or IN_FLIGHT -> DELIVERED
    C->>S: GET /a2b34
    S-->>C: 200 booking details
```

## Delivery states

```mermaid
stateDiagram-v2
    [*] --> PENDING: booking created
    PENDING --> IN_FLIGHT: claimed by a tick, attempts + 1
    IN_FLIGHT --> PENDING: send failed, or no ack before the lease ends
    IN_FLIGHT --> DELIVERED: ack
    PENDING --> DELIVERED: late ack
    DELIVERED --> [*]
```

## The decisions, and why

**1. The store enforces uniqueness, not the route.**
`createBooking` checks "code is free" and "reservation is new" and inserts, all inside one
serialized write. With async I/O, "look it up, then insert" in the route is a race: two requests
can both see "free". The route only retries with a new code when the store says `code_taken`.

**2. The booking and its delivery job are one write.**
There is no moment where a booking exists without a delivery job. A crash right after the POST
cannot lose a confirmation.

**3. A 2xx from the device is not the ack.**
A 2xx only says the network carried the message. The device acks with a separate call that carries
a token only the server can make. Only that call marks the delivery `DELIVERED`.

**4. "Never twice" is done at the receiver.**
Over a network that loses messages, the server cannot send exactly once: if the ack is lost, it
cannot know the device has the message, and it must send again. So the server sends at least once,
always with the same `messageId`, and the device drops a `messageId` it already has (and acks it
again). The guest sees each confirmation once. The server does its part too: it stops at the first
ack, it never has two sends open for one message, and one reservation gets one delivery.

**5. Retries: lease, backoff, never give up.**
A claimed delivery has a lease (`ACK_TIMEOUT_MS`). If no ack comes before it ends, the next tick
puts it back to `PENDING` with a wait that grows (exponential, random "full jitter", capped). There
is no last attempt. After `ALERT_AFTER_ATTEMPTS` the delivery is flagged `stuck`, logged once and
counted in `/metrics`, so a person can step in.

**6. Every state change is a compare-and-set.**
The dispatcher, the ack route and the "device is online" route can all touch the same delivery.
Each one says what state it expects, and the store changes nothing if that is no longer true. So a
slow send that fails late cannot undo an ack that already arrived.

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

## What this does not handle

One server process only, no rate limit on `GET /:code`, and every store write is O(n). The README
lists these under NOT BUILT with what I would do about each.
