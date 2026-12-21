# Diagrams

Three diagrams of one confirmation delivery, and six plain lines that match the system diagram.
The third one came with change 1: a contact change with a late ack from the old contact.

## Delivery states

```mermaid
stateDiagram-v2
    [*] --> PENDING : booking saved with its delivery
    PENDING --> IN_FLIGHT : dispatcher claims it, attempts plus 1, lease set
    IN_FLIGHT --> DELIVERED : ack accepted
    IN_FLIGHT --> PENDING : lease ends with no ack, or the send fails, wait for the backoff
    PENDING --> DELIVERED : late ack accepted
    PENDING --> PENDING : contact changed, due now
    IN_FLIGHT --> PENDING : contact changed, due now, the open send is not stopped
    DELIVERED --> [*]

    note right of PENDING
        stuck is a flag, not a state.
        It turns true when a try fails or times out
        and attempts has reached ALERT_AFTER_ATTEMPTS.
        Retries go on.
        Only an accepted ack clears it.
    end note
```

## Ack lost, retry, repeat dropped

```mermaid
sequenceDiagram
    participant B as Booking system
    participant S as Server
    participant DB as Store
    participant G as Guest device

    B->>S: POST /bookings with reservationId and guest
    S->>DB: createBooking, booking and PENDING delivery in one write
    S-->>B: 202 pending_delivery, no confirmation code
    S->>DB: claimDue, now IN_FLIGHT, attempts 1, lease set
    S->>G: POST /devices/guest/inbox, header x-signature, body messageId, confirmationCode and ackToken
    G-->>S: 200 received
    Note over G: shows the confirmation once
    G--xS: POST /acks with messageId and ackToken, lost on the way
    Note over S,DB: lease ends, no ack seen
    S->>DB: back to PENDING, wait for the backoff
    S->>DB: claimDue, IN_FLIGHT again, attempts 2
    S->>G: POST /devices/guest/inbox, same messageId and confirmationCode, x-signature
    G-->>S: 200 received, duplicate true
    Note over G: drops the repeat, shows nothing
    G->>S: POST /acks with messageId and ackToken
    S->>DB: mark DELIVERED, stuck false
    S-->>G: 204
```

## A contact change, and a late ack from the old contact

```mermaid
sequenceDiagram
    participant B as Booking system
    participant S as Server
    participant DB as Store
    participant A as Old contact
    participant N as New contact

    B->>S: POST /bookings with reservationId, guest and channel email
    S->>DB: createBooking, booking and PENDING delivery in one write
    S->>DB: claimDue, now IN_FLIGHT, attempts 1
    S->>A: POST /devices/guest/inbox, messageId, confirmationCode and the ackToken of send 1
    A-->>S: 200 received
    Note over A: shows the confirmation, its ack is slow
    B->>S: PUT /bookings/reservationId/contact with the new guest and channel sms
    S->>DB: changeContact, one write, PENDING and due now, sendsToOldContacts 1
    S-->>B: 200 changed true
    S->>DB: claimDue, IN_FLIGHT again, attempts 2
    S->>N: POST /devices/guest/inbox, same messageId and confirmationCode, the ackToken of send 2
    N-->>S: 200 received
    Note over N: shows the confirmation once
    A->>S: POST /acks with the ackToken of send 1, late
    Note over S,DB: send 1 was made before the change, so this ack does not count
    S->>DB: ignoredAcks plus 1, still IN_FLIGHT
    S-->>A: 204
    N->>S: POST /acks with the ackToken of send 2
    S->>DB: mark DELIVERED
    S-->>N: 204
```

Only the new contact's ack completes the delivery. In this story the guest has seen the code on
both contacts: the old one had already shown it before the change. The server cannot prevent that,
see decision 17 in [DESIGN.md](DESIGN.md).

## One message, six steps

1. The Booking API saves the booking and its delivery in one write to the Store.
2. The dispatcher claims the due delivery from the Store and sets a lease.
3. The dispatcher sends the message to the guest's device, signed with `x-signature`.
4. The device shows the confirmation once and sends its ack to the Ack API with the `ackToken`.
5. The Ack API marks the delivery DELIVERED in the Store.
6. The ops console reads the deliveries from the Store and can ask for a resend.
