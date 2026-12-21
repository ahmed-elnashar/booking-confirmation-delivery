// Shared types. This file is the contract between the server, the store and the tests.
// The wire format (what goes over HTTP) is described in docs/PROTOCOL.md.

/** PENDING: waiting for its next try. IN_FLIGHT: sent, waiting for the ack. DELIVERED: acked, final. */
export type DeliveryState = 'PENDING' | 'IN_FLIGHT' | 'DELIVERED';

/** How the code reaches the guest. Both are simulated: see docs/PROTOCOL.md, section 2. */
export type Channel = 'sms' | 'email';

/**
 * Where the code goes: an address and, since change 1, a channel.
 * No `channel` means a contact from before change 1: any text, sent as before, never checked.
 * With a channel the address is stored cleaned: a phone number as `+` and digits, an email lowercased.
 */
export interface Contact {
  guest: string;
  channel?: Channel;
}

export interface Booking {
  reservationId: string;
  /** The address of the contact the booking has now. A contact change replaces it. */
  guest: string;
  /** Missing on a contact without a channel. */
  channel?: Channel;
  /** 5 characters, a-z and 0-9, unique across all bookings. */
  confirmationCode: string;
  /** ISO 8601 timestamp. */
  createdAt: string;
}

/**
 * How one send ended at the HTTP level.
 * accepted: the device answered 2xx. This is NOT the ack, the ack is a separate call.
 * rejected: the device answered with a non-2xx status.
 * network_error: no answer (connection refused, timeout, reset).
 */
export type AttemptOutcome = 'accepted' | 'rejected' | 'network_error';

export interface DeliveryAttempt {
  /** 1 for the first send, 2 for the first retry, and so on. */
  attempt: number;
  sentAt: string;
  outcome: AttemptOutcome;
  httpStatus: number | null;
  latencyMs: number;
  error: string | null;
}

/** One delivery job per booking. It is created in the same store write as the booking. */
export interface Delivery {
  /** Stable id of the message. It is the same on every retry, the device uses it to drop repeats. */
  messageId: string;
  reservationId: string;
  /** Same contact as the booking, always: both change in one store write (changeContact). */
  guest: string;
  /** Missing on a contact without a channel. */
  channel?: Channel;
  confirmationCode: string;
  state: DeliveryState;
  /**
   * Number of sends started so far. It is also the number of a send: the first send is 1. It never
   * goes down and a contact change does not reset it, because the guards against a late result of
   * an older send compare it.
   */
  attempts: number;
  /** Epoch ms. A PENDING delivery is due when nextAttemptAt <= now. */
  nextAttemptAt: number;
  /** Epoch ms. Set while IN_FLIGHT: the time we stop waiting for the ack. Null otherwise. */
  leaseUntil: number | null;
  /** True once attempts reached ALERT_AFTER_ATTEMPTS. Retries still go on. The ack sets it back to false. */
  stuck: boolean;
  createdAt: string;
  deliveredAt: string | null;
  /** The last attempts, oldest first. Capped at HISTORY_LIMIT entries. */
  history: DeliveryAttempt[];
  /**
   * Epoch ms. Set when the device said "I am online" while a send to it was open (IN_FLIGHT).
   * If that send then fails or gets no ack, the retry is due at once, not after a backoff.
   * Cleared when the delivery leaves IN_FLIGHT. Missing or null means not set.
   */
  wokenAt?: number | null;
  /**
   * The value of `attempts` at the last contact change. Missing or 0: no send was made before a
   * contact change. A send with a number at or below it was made before the last change, and its
   * ack does not count, also when the guest has changed back to that contact since.
   * Backoff and the stuck rule count only the sends above it.
   */
  sendsToOldContacts?: number;
  /**
   * How many valid acks were ignored because they were for a send made before the last contact
   * change. Missing: none.
   * It stops at IGNORED_ACKS_LIMIT: later ones are still answered and logged, but nothing is written.
   */
  ignoredAcks?: number;
}

export const HISTORY_LIMIT = 50;

/** An ignored ack can be repeated without end, and every count is a store write. So it stops here. */
export const IGNORED_ACKS_LIMIT = 100;

export type CreateBookingResult =
  | { ok: true }
  /** Another booking already has this code. The caller makes a new code and tries again. */
  | { ok: false; reason: 'code_taken' }
  /** This reservation already has a booking. Nothing was written. */
  | { ok: false; reason: 'reservation_exists'; booking: Booking };

/** The condition part of a compare-and-set on a delivery. */
export interface DeliveryExpectation {
  /** The update only happens if the current state is one of these. */
  states: DeliveryState[];
  /** If set, the update only happens if the current attempts count is exactly this. */
  attempts?: number;
}

/** What updateDelivery may change. The contact and sendsToOldContacts only change through changeContact. */
export type DeliveryPatch = Partial<
  Omit<
    Delivery,
    'messageId' | 'reservationId' | 'guest' | 'channel' | 'confirmationCode' | 'createdAt' | 'sendsToOldContacts'
  >
>;

export type ChangeContactResult =
  /** changed false: it is the contact the booking already has. Nothing was written. */
  | { ok: true; changed: boolean; delivery: Delivery }
  | { ok: false; reason: 'not_found' }
  /** The ack was first: the code is delivered, to the contact the booking has. Nothing was written. */
  | { ok: false; reason: 'already_delivered'; delivery: Delivery };

/**
 * The only way to read or write state. Every method is async, as if it was real I/O.
 *
 * Rules for every implementation:
 * - Each write method is atomic: no other store call can see a half-done write.
 * - Returned objects are copies. Changing them does not change the store.
 * - MemoryStore and FileStore assume one server process (no locking across processes). PgStore
 *   locks rows, so several processes can share one database.
 */
export interface Store {
  /**
   * Inserts the booking and its delivery in one write, or writes nothing.
   * The store itself enforces "one booking per code" and "one booking per reservation".
   * If both checks fail, it reports reservation_exists.
   */
  createBooking(booking: Booking, delivery: Delivery): Promise<CreateBookingResult>;
  getByCode(confirmationCode: string): Promise<Booking | null>;
  getByReservation(reservationId: string): Promise<Booking | null>;
  getDelivery(messageId: string): Promise<Delivery | null>;
  getDeliveryByReservation(reservationId: string): Promise<Delivery | null>;
  /**
   * Takes up to `limit` deliveries that are PENDING and due (nextAttemptAt <= now), oldest due first.
   * In the same write it moves each one to IN_FLIGHT, adds 1 to attempts and sets
   * leaseUntil = now + leaseMs. A delivery can never be returned by two calls at the same time.
   */
  claimDue(now: number, limit: number, leaseMs: number): Promise<Delivery[]>;
  /**
   * Compare-and-set. If the delivery exists and matches `expect`, applies the patch returned by
   * `update(current)` and returns the new delivery. Otherwise changes nothing and returns null.
   * `update` must be a pure, synchronous function.
   */
  updateDelivery(
    messageId: string,
    expect: DeliveryExpectation,
    update: (current: Delivery) => DeliveryPatch,
  ): Promise<Delivery | null>;
  /**
   * The only way to change a contact. One write, or nothing. In this order:
   * 1. No booking for this reservation: not_found.
   * 2. `next(current)` returns null, which means "same contact": ok with changed false. Nothing is
   *    written, also when the delivery is DELIVERED.
   * 3. The delivery is DELIVERED: already_delivered. Nothing is written.
   * 4. Otherwise the booking and the delivery get the contact that `next` returned (a missing
   *    channel removes the stored one), and the delivery gets: state PENDING, nextAttemptAt = now,
   *    leaseUntil = null, wokenAt = null, stuck = false, sendsToOldContacts = attempts
   *    (left out while attempts is 0: missing and 0 mean the same).
   * attempts, messageId, confirmationCode, createdAt, history and ignoredAcks never change here.
   * A send to the old contact that is open at that moment is not stopped: it still ends, its result
   * is written to the history, and its ack does not count.
   * `next` must be a pure, synchronous function. It gets a copy.
   */
  changeContact(
    reservationId: string,
    now: number,
    next: (current: Contact) => Contact | null,
  ): Promise<ChangeContactResult>;
  listDeliveries(): Promise<Delivery[]>;
  /** Waits for writes in progress to finish. */
  close(): Promise<void>;
}

/** Server settings. Every value comes from an env var with a default that is good for a demo. */
export interface Config {
  /** PORT, default 3000. */
  port: number;
  /** STORE, 'file' (default), 'memory' or 'pg'. */
  store: 'file' | 'memory' | 'pg';
  /** DATABASE_URL. Only used with STORE=pg. */
  databaseUrl: string;
  /** DATA_FILE, default './data/store.json'. */
  dataFile: string;
  /** STORE_LATENCY_MS, default 0. Every store call waits a random 0..N ms first. */
  storeLatencyMs: number;
  /** GUEST_BASE_URL, default 'http://localhost:4000'. Where the simulated devices live. No trailing slash. */
  guestBaseUrl: string;
  /** WEBHOOK_SECRET, required. Shared with the device. Signs every outgoing message. */
  webhookSecret: string;
  /** ACK_SECRET, required. Server only. Makes the ack tokens. */
  ackSecret: string;
  /** TICK_MS, default 250. How often the dispatcher looks for due deliveries. */
  tickMs: number;
  /** ACK_TIMEOUT_MS, default 3000. How long we wait for the ack before we retry. */
  ackTimeoutMs: number;
  /** SEND_TIMEOUT_MS, default 2000. Timeout of one HTTP send. Must be lower than ackTimeoutMs. */
  sendTimeoutMs: number;
  /** BACKOFF_BASE_MS, default 500. */
  backoffBaseMs: number;
  /** BACKOFF_CAP_MS, default 30000. */
  backoffCapMs: number;
  /** ALERT_AFTER_ATTEMPTS, default 10. After this many sends the delivery is flagged stuck. */
  alertAfterAttempts: number;
  /** CLAIM_BATCH, default 50. Most deliveries claimed in one tick. */
  claimBatch: number;
  /**
   * SHUTDOWN_GRACE_MS, default 3000. One budget for the whole shutdown: waiting for the open sends,
   * then for the acks of the last sends. When it runs out the server closes anyway.
   */
  shutdownGraceMs: number;
  /**
   * OPS_TOKEN, required by loadConfig. The `/ops/*` routes want it in the `x-ops-token` header.
   * `/health` and `/metrics` stay open. A config built in code with '' turns the ops routes off.
   */
  opsToken: string;
  /**
   * LOOKUP_MISS_LIMIT, default 10. How many `GET /:code` lookups of an unknown code (404) one IP
   * may make per window before every lookup from it gets 429. 0 turns the limit off.
   */
  lookupMissLimit: number;
  /** LOOKUP_MISS_WINDOW_MS, default 60000. Length of that window. */
  lookupMissWindowMs: number;
}
