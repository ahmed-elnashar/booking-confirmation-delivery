import type { FastifyReply } from 'fastify';

/** One line of the live log. These fields and nothing else: see toEvent. */
export interface OpsEvent {
  id: number;
  time: string;
  level: string;
  msg: string;
  reservationId?: string;
  messageId?: string;
  attempts?: number;
  delayMs?: number;
  outcome?: string;
  httpStatus?: number | null;
  method?: string;
  url?: string;
  statusCode?: number;
}

export type OpsEventInput = Omit<OpsEvent, 'id'>;

export interface EventBuffer {
  push(event: OpsEventInput): OpsEvent;
  list(): OpsEvent[];
  subscribe(listener: (event: OpsEvent) => void): () => void;
}

export function createEventBuffer({ limit = 200 }: { limit?: number } = {}): EventBuffer {
  const events: OpsEvent[] = [];
  const listeners = new Set<(event: OpsEvent) => void>();
  let nextId = 1;
  return {
    push(input) {
      const event = { id: nextId++, ...input };
      events.push(event);
      if (events.length > limit) events.shift();
      for (const listener of listeners) {
        // One broken listener must not stop the others, or the log line that fed it.
        try {
          listener(event);
        } catch {
          listeners.delete(listener);
        }
      }
      return event;
    },
    list: () => [...events],
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const LEVELS: Record<number, string> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };

const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const obj = (value: unknown) =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : ({} as Record<string, unknown>);

/**
 * An event from one parsed log record. A whitelist on purpose: every field is copied by name, so a
 * code or a guest contact cannot reach the stream even if a future log line carries one.
 * `redact` must be the same function the request logs use for their URL.
 */
export function toEvent(record: unknown, redact: (url: string) => string): OpsEventInput {
  const r = obj(record);
  const req = obj(r.req);
  const res = obj(r.res);
  const level = num(r.level);
  const time = num(r.time);
  const url = str(req.url) ?? str(r.url);
  const httpStatus = r.httpStatus === null ? null : num(r.httpStatus);
  const event: OpsEventInput = {
    time: new Date(time ?? Date.now()).toISOString(),
    level: level === undefined ? 'info' : (LEVELS[level] ?? String(level)),
    msg: str(r.msg) ?? '',
    reservationId: str(r.reservationId),
    messageId: str(r.messageId),
    attempts: num(r.attempts),
    delayMs: num(r.delayMs),
    outcome: str(r.outcome),
    httpStatus,
    method: str(req.method) ?? str(r.method),
    url: url === undefined ? undefined : redact(url),
    statusCode: num(res.statusCode) ?? num(r.statusCode),
  };
  // Drop the empty keys, so the JSON holds only what the line had.
  for (const key of Object.keys(event) as (keyof OpsEventInput)[]) {
    if (event[key] === undefined) delete event[key];
  }
  return event;
}

/**
 * A pino destination that writes every line on to `write` unchanged and also feeds the buffer.
 * Parsing never throws: a line that is not JSON still goes out, it is just not an event.
 */
export function teeLogStream(events: EventBuffer, redact: (url: string) => string, write: (line: string) => void) {
  return {
    write(line: string) {
      write(line);
      try {
        events.push(toEvent(JSON.parse(line) as unknown, redact));
      } catch {
        // Not a JSON line. stdout already has it.
      }
    },
  };
}

export const HEARTBEAT_MS = 15_000;

/**
 * Streams the buffer and then every new event as server-sent events. Returns a function that ends
 * the stream, for shutdown.
 */
export function streamEvents(reply: FastifyReply, events: EventBuffer, onEnd: () => void): () => void {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  });
  const send = (event: OpsEvent) => raw.write(`data: ${JSON.stringify(event)}\n\n`);
  for (const event of events.list()) send(event);
  const unsubscribe = events.subscribe(send);
  const heartbeat = setInterval(() => raw.write(': heartbeat\n\n'), HEARTBEAT_MS);
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    unsubscribe();
    onEnd();
    if (!raw.writableEnded) raw.end();
  };
  raw.on('close', end);
  return end;
}
