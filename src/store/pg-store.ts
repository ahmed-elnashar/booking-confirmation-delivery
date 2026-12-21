import pg from 'pg';
import type {
  Booking,
  ChangeContactResult,
  Channel,
  Contact,
  CreateBookingResult,
  Delivery,
  DeliveryExpectation,
  DeliveryPatch,
  Store,
} from '../types';

export interface PgStoreOptions {
  connectionString: string;
  /** Postgres schema for the tables. Default 'public'. Any other schema is created if missing. */
  schema?: string;
  /** Every call first waits a random 0..latencyMs ms, like MemoryStore. */
  latencyMs?: number;
}

/** How long open() keeps trying the first connection, so the server can start next to a booting database. */
const CONNECT_RETRY_MS = 15_000;
const CONNECT_RETRY_GAP_MS = 500;

const RESERVATION_KEY = 'bookings_pkey';
const CODE_KEY = 'bookings_confirmation_code_key';

/** Fields a patch may never change. The contact and sendsToOldContacts change only in changeContact. */
const READ_ONLY_FIELDS = [
  'messageId',
  'reservationId',
  'guest',
  'channel',
  'confirmationCode',
  'createdAt',
  'sendsToOldContacts',
] as const;

/**
 * The production answer behind the same Store interface. What it gives that FileStore does not:
 * - "one booking per code" and "one booking per reservation" are unique constraints, so they hold
 *   even with several server processes writing at once;
 * - claimDue and updateDelivery take row locks, so several server processes can share one database
 *   without sending the same delivery twice;
 * - a write touches its own rows only, it does not rewrite the whole data set.
 * Honest limit: the dispatcher sweep and /metrics still call listDeliveries, which reads every row.
 *
 * Inside one process the calls still run one at a time, in call order, like MemoryStore: the Store
 * contract (and its tests) promise that a read started after a write sees that write.
 */
export class PgStore implements Store {
  private readonly bookings: string;
  private readonly deliveries: string;
  private readonly latencyMs: number;
  private tail: Promise<unknown> = Promise.resolve();
  private ended = false;

  private constructor(
    private readonly pool: pg.Pool,
    schema: string,
    latencyMs: number,
  ) {
    this.bookings = `${quoteIdent(schema)}.bookings`;
    this.deliveries = `${quoteIdent(schema)}.deliveries`;
    this.latencyMs = latencyMs;
  }

  static async open(options: PgStoreOptions): Promise<PgStore> {
    const schema = options.schema ?? 'public';
    quoteIdent(schema); // Fails on a bad name before a pool exists that would need closing.
    const pool = new pg.Pool({ connectionString: options.connectionString });
    // Without a listener, an idle connection that the database drops would crash the process.
    pool.on('error', () => undefined);
    const store = new PgStore(pool, schema, options.latencyMs ?? 0);
    try {
      await waitForDatabase(pool);
      await store.createTables(schema);
    } catch (err) {
      await pool.end();
      throw safeError(err);
    }
    return store;
  }

  createBooking(booking: Booking, delivery: Delivery): Promise<CreateBookingResult> {
    return this.run(async (client) => {
      if (delivery.reservationId !== booking.reservationId || delivery.confirmationCode !== booking.confirmationCode) {
        throw new Error('delivery does not belong to the booking');
      }
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO ${this.bookings} (reservation_id, guest, confirmation_code, created_at, channel)
           VALUES ($1, $2, $3, $4, $5)`,
          [booking.reservationId, booking.guest, booking.confirmationCode, booking.createdAt, booking.channel ?? null],
        );
        await client.query(
          `INSERT INTO ${this.deliveries} (message_id, reservation_id, guest, confirmation_code, state, attempts,
             next_attempt_at, lease_until, stuck, created_at, delivered_at, history, woken_at,
             channel, sends_to_old_contacts, ignored_acks)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
          [
            delivery.messageId,
            delivery.reservationId,
            delivery.guest,
            delivery.confirmationCode,
            delivery.state,
            delivery.attempts,
            delivery.nextAttemptAt,
            delivery.leaseUntil,
            delivery.stuck,
            delivery.createdAt,
            delivery.deliveredAt,
            // pg sends a JS array as a Postgres array, not as JSON.
            JSON.stringify(delivery.history),
            delivery.wokenAt ?? null,
            delivery.channel ?? null,
            delivery.sendsToOldContacts ?? null,
            delivery.ignoredAcks ?? null,
          ],
        );
        await client.query('COMMIT');
        return { ok: true };
      } catch (err) {
        await client.query('ROLLBACK');
        const constraint = uniqueViolation(err);
        if (constraint !== RESERVATION_KEY && constraint !== CODE_KEY) throw err;
        // The constraint was the guard. Now say why, with reservation_exists first, as the contract wants.
        const existing = await client.query(`SELECT * FROM ${this.bookings} WHERE reservation_id = $1`, [
          booking.reservationId,
        ]);
        if (existing.rows[0]) return { ok: false, reason: 'reservation_exists', booking: toBooking(existing.rows[0]) };
        if (constraint === CODE_KEY) return { ok: false, reason: 'code_taken' };
        // The other booking of this reservation is gone again. Rare enough to just report it.
        throw err;
      }
    });
  }

  getByCode(confirmationCode: string): Promise<Booking | null> {
    return this.run(async (client) => {
      const { rows } = await client.query(`SELECT * FROM ${this.bookings} WHERE confirmation_code = $1`, [
        confirmationCode,
      ]);
      return rows[0] ? toBooking(rows[0]) : null;
    });
  }

  getByReservation(reservationId: string): Promise<Booking | null> {
    return this.run(async (client) => {
      const { rows } = await client.query(`SELECT * FROM ${this.bookings} WHERE reservation_id = $1`, [reservationId]);
      return rows[0] ? toBooking(rows[0]) : null;
    });
  }

  getDelivery(messageId: string): Promise<Delivery | null> {
    return this.run(async (client) => {
      const { rows } = await client.query(`SELECT * FROM ${this.deliveries} WHERE message_id = $1`, [messageId]);
      return rows[0] ? toDelivery(rows[0]) : null;
    });
  }

  getDeliveryByReservation(reservationId: string): Promise<Delivery | null> {
    return this.run(async (client) => {
      const { rows } = await client.query(`SELECT * FROM ${this.deliveries} WHERE reservation_id = $1`, [
        reservationId,
      ]);
      return rows[0] ? toDelivery(rows[0]) : null;
    });
  }

  claimDue(now: number, limit: number, leaseMs: number): Promise<Delivery[]> {
    return this.run(async (client) => {
      if (limit <= 0) return [];
      // SKIP LOCKED: rows another process is claiming right now are left to it, not waited for.
      const { rows } = await client.query(
        `UPDATE ${this.deliveries}
         SET state = 'IN_FLIGHT', attempts = attempts + 1, lease_until = $2::bigint
         WHERE message_id IN (
           SELECT message_id FROM ${this.deliveries}
           WHERE state = 'PENDING' AND next_attempt_at <= $1::bigint
           ORDER BY next_attempt_at, seq
           LIMIT $3
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        [now, now + leaseMs, limit],
      );
      // RETURNING has no order of its own: sort like the subquery did.
      rows.sort((a, b) => Number(a.next_attempt_at) - Number(b.next_attempt_at) || Number(a.seq) - Number(b.seq));
      return rows.map(toDelivery);
    });
  }

  updateDelivery(
    messageId: string,
    expect: DeliveryExpectation,
    update: (current: Delivery) => DeliveryPatch,
  ): Promise<Delivery | null> {
    return this.run(async (client) => {
      await client.query('BEGIN');
      try {
        const { rows } = await client.query(`SELECT * FROM ${this.deliveries} WHERE message_id = $1 FOR UPDATE`, [
          messageId,
        ]);
        const current = rows[0] ? toDelivery(rows[0]) : null;
        if (
          !current ||
          !expect.states.includes(current.state) ||
          (expect.attempts !== undefined && current.attempts !== expect.attempts)
        ) {
          await client.query('ROLLBACK');
          return null;
        }

        // A deep copy: toDelivery makes a new object, but the history array inside is the one pg
        // parsed, shared with `current`. The callback must not be able to change what we merge into.
        const patch: Record<string, unknown> = { ...update(structuredClone(current)) };
        for (const field of READ_ONLY_FIELDS) delete patch[field];
        // An explicit undefined in a Partial means "not given", not "erase this field".
        for (const key of Object.keys(patch)) if (patch[key] === undefined) delete patch[key];
        const next: Delivery = { ...current, ...patch };

        const updated = await client.query(
          `UPDATE ${this.deliveries}
           SET state = $2, attempts = $3, next_attempt_at = $4, lease_until = $5, stuck = $6,
               delivered_at = $7, history = $8, woken_at = $9, ignored_acks = $10
           WHERE message_id = $1
           RETURNING *`,
          [
            messageId,
            next.state,
            next.attempts,
            next.nextAttemptAt,
            next.leaseUntil,
            next.stuck,
            next.deliveredAt,
            JSON.stringify(next.history),
            next.wokenAt ?? null,
            next.ignoredAcks ?? null,
          ],
        );
        await client.query('COMMIT');
        return toDelivery(updated.rows[0]);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
  }

  changeContact(
    reservationId: string,
    now: number,
    next: (current: Contact) => Contact | null,
  ): Promise<ChangeContactResult> {
    return this.run(async (client) => {
      await client.query('BEGIN');
      try {
        // Always the booking row first, then the delivery row. The other writes lock the delivery
        // row only, so this order cannot deadlock with them. claimDue skips locked rows, it never waits.
        const bookingRows = await client.query(`SELECT * FROM ${this.bookings} WHERE reservation_id = $1 FOR UPDATE`, [
          reservationId,
        ]);
        const deliveryRows = await client.query(
          `SELECT * FROM ${this.deliveries} WHERE reservation_id = $1 FOR UPDATE`,
          [reservationId],
        );
        if (!bookingRows.rows[0] || !deliveryRows.rows[0]) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'not_found' };
        }
        const booking = toBooking(bookingRows.rows[0]);
        const current = toDelivery(deliveryRows.rows[0]);

        // The order of these checks is the contract: "same contact" wins over "already delivered".
        const contact = next(contactOf(booking));
        if (contact === null) {
          await client.query('ROLLBACK');
          return { ok: true, changed: false, delivery: current };
        }
        if (current.state === 'DELIVERED') {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'already_delivered', delivery: current };
        }

        await client.query(`UPDATE ${this.bookings} SET guest = $2, channel = $3 WHERE reservation_id = $1`, [
          reservationId,
          contact.guest,
          contact.channel ?? null,
        ]);
        // NULLIF: missing and 0 mean the same, and a row only gets the new values when they are above 0.
        const updated = await client.query(
          `UPDATE ${this.deliveries}
           SET guest = $2, channel = $3, state = 'PENDING', next_attempt_at = $4, lease_until = NULL,
               woken_at = NULL, stuck = false, sends_to_old_contacts = NULLIF(attempts, 0)
           WHERE message_id = $1
           RETURNING *`,
          [current.messageId, contact.guest, contact.channel ?? null, now],
        );
        await client.query('COMMIT');
        return { ok: true, changed: true, delivery: toDelivery(updated.rows[0]) };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
  }

  listDeliveries(): Promise<Delivery[]> {
    return this.run(async (client) => {
      const { rows } = await client.query(`SELECT * FROM ${this.deliveries} ORDER BY seq`);
      return rows.map(toDelivery);
    });
  }

  /** Every booking and delivery, oldest first. For the reconciliation, not part of Store. */
  snapshot(): Promise<{ bookings: Booking[]; deliveries: Delivery[] }> {
    return this.run(async (client) => {
      // One transaction, so both lists come from the same moment.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try {
        const bookings = await client.query(`SELECT * FROM ${this.bookings} ORDER BY seq`);
        const deliveries = await client.query(`SELECT * FROM ${this.deliveries} ORDER BY seq`);
        return { bookings: bookings.rows.map(toBooking), deliveries: deliveries.rows.map(toDelivery) };
      } finally {
        await client.query('COMMIT');
      }
    });
  }

  async close(): Promise<void> {
    // A call can join the chain while we wait, so wait until the tail stops moving.
    let tail: Promise<unknown>;
    do {
      tail = this.tail;
      await tail;
    } while (tail !== this.tail);
    if (this.ended) return;
    this.ended = true;
    await this.pool.end();
  }

  private async createTables(schema: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Two processes starting at once on an empty database would race on CREATE TABLE IF NOT EXISTS.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('booking-confirmation-delivery schema'))");
      if (schema !== 'public') await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${this.bookings} (
          reservation_id text NOT NULL,
          guest text NOT NULL,
          confirmation_code text NOT NULL,
          created_at text NOT NULL,
          seq bigint GENERATED ALWAYS AS IDENTITY,
          CONSTRAINT ${RESERVATION_KEY} PRIMARY KEY (reservation_id),
          CONSTRAINT ${CODE_KEY} UNIQUE (confirmation_code)
        )`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${this.deliveries} (
          message_id text PRIMARY KEY,
          reservation_id text NOT NULL UNIQUE REFERENCES ${this.bookings} (reservation_id),
          guest text NOT NULL,
          confirmation_code text NOT NULL,
          state text NOT NULL CHECK (state IN ('PENDING', 'IN_FLIGHT', 'DELIVERED')),
          attempts integer NOT NULL,
          next_attempt_at bigint NOT NULL,
          lease_until bigint,
          stuck boolean NOT NULL,
          created_at text NOT NULL,
          delivered_at text,
          history jsonb NOT NULL,
          woken_at bigint,
          seq bigint GENERATED ALWAYS AS IDENTITY
        )`);
      // Change 1 columns. Only here, not in CREATE TABLE, so a new database and one made before
      // change 1 end with the same columns. ALTER TABLE locks the table against every other
      // process, even when the column exists, so it only runs for a table that misses one.
      const { rows } = await client.query(
        `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name IN ('bookings', 'deliveries')
           AND column_name IN ('channel', 'sends_to_old_contacts', 'ignored_acks')`,
        [schema],
      );
      const present = new Set(rows.map((row) => row.name as string));
      if (!present.has('bookings.channel')) {
        await client.query(`ALTER TABLE ${this.bookings} ADD COLUMN IF NOT EXISTS channel text`);
      }
      if (['channel', 'sends_to_old_contacts', 'ignored_acks'].some((c) => !present.has(`deliveries.${c}`))) {
        await client.query(`
          ALTER TABLE ${this.deliveries}
            ADD COLUMN IF NOT EXISTS channel text,
            ADD COLUMN IF NOT EXISTS sends_to_old_contacts integer,
            ADD COLUMN IF NOT EXISTS ignored_acks integer`);
      }
      await client.query(
        `CREATE INDEX IF NOT EXISTS deliveries_due_idx ON ${this.deliveries} (state, next_attempt_at)`,
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Runs `task` with its own connection, after every earlier call settled. A failed task rejects
   * with a cleaned error and does not block the next call.
   */
  private run<T>(task: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      await this.simulateLatency();
      const client = await this.pool.connect();
      try {
        const value = await task(client);
        client.release();
        return value;
      } catch (err) {
        // After an error the connection may still be inside a transaction: drop it, do not reuse it.
        client.release(true);
        throw safeError(err);
      }
    });
    // The next call waits for this one to settle, but must not inherit its error.
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async simulateLatency(): Promise<void> {
    if (this.latencyMs <= 0) return;
    const ms = Math.random() * this.latencyMs;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

type Row = Record<string, unknown>;

function toBooking(row: Row): Booking {
  const booking: Booking = {
    reservationId: row.reservation_id as string,
    guest: row.guest as string,
    confirmationCode: row.confirmation_code as string,
    createdAt: row.created_at as string,
  };
  // Like woken_at: a null column is left out, so a row from before change 1 reads as it did.
  if (row.channel !== null) booking.channel = row.channel as Channel;
  return booking;
}

/** A new object, so `next` cannot change what we compare. No channel key when there is none. */
function contactOf(booking: Booking): Contact {
  return booking.channel === undefined ? { guest: booking.guest } : { guest: booking.guest, channel: booking.channel };
}

function toDelivery(row: Row | undefined): Delivery {
  if (!row) throw new Error('missing delivery row');
  const delivery: Delivery = {
    messageId: row.message_id as string,
    reservationId: row.reservation_id as string,
    guest: row.guest as string,
    confirmationCode: row.confirmation_code as string,
    state: row.state as Delivery['state'],
    attempts: row.attempts as number,
    // pg returns bigint as a string, because it can be larger than a JS number.
    nextAttemptAt: Number(row.next_attempt_at),
    leaseUntil: row.lease_until === null ? null : Number(row.lease_until),
    stuck: row.stuck as boolean,
    createdAt: row.created_at as string,
    deliveredAt: row.delivered_at as string | null,
    history: row.history as Delivery['history'],
  };
  // Missing and null mean the same. Leaving it out matches what the other stores give for a new delivery.
  if (row.woken_at !== null) delivery.wokenAt = Number(row.woken_at);
  if (row.channel !== null) delivery.channel = row.channel as Channel;
  if (row.sends_to_old_contacts !== null) delivery.sendsToOldContacts = row.sends_to_old_contacts as number;
  if (row.ignored_acks !== null) delivery.ignoredAcks = row.ignored_acks as number;
  return delivery;
}

function isDatabaseError(err: unknown): err is pg.DatabaseError {
  return err instanceof pg.DatabaseError;
}

/** The constraint name of a unique violation (SQLSTATE 23505), or null for any other error. */
function uniqueViolation(err: unknown): string | null {
  return isDatabaseError(err) && err.code === '23505' ? (err.constraint ?? null) : null;
}

/**
 * Postgres puts the clashing values in `detail` ("Key (confirmation_code)=(...) already exists"), and
 * a logger prints every field of an error. So a database error leaves here without those fields.
 */
function safeError(err: unknown): unknown {
  if (!isDatabaseError(err)) return err;
  const clean = new Error(`postgres error ${err.code ?? 'unknown'}: ${err.message}`);
  return Object.assign(clean, { code: err.code, constraint: err.constraint });
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error('schema name must be lower case letters, digits and _');
  return `"${name}"`;
}

async function waitForDatabase(pool: pg.Pool): Promise<void> {
  const deadline = Date.now() + CONNECT_RETRY_MS;
  for (;;) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (Date.now() + CONNECT_RETRY_GAP_MS > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_GAP_MS));
    }
  }
}
