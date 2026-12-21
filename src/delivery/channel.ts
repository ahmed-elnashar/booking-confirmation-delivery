import { makeAckToken, signBody } from '../shared/signing';
import type { Config, Delivery, DeliveryAttempt } from '../types';

export interface ChannelDeps {
  config: Config;
  fetchImpl: typeof fetch;
  now: () => number;
}

const MAX_ERROR_LENGTH = 200;

/**
 * Sends one confirmation to the guest's device (PROTOCOL section 2) and reports how the HTTP call
 * ended. Never throws: a failed send is an outcome, not an error, and the dispatcher retries it.
 */
export async function sendConfirmation(delivery: Delivery, deps: ChannelDeps): Promise<DeliveryAttempt> {
  const { config, fetchImpl, now } = deps;
  const startedAt = now();
  const sentAt = new Date(startedAt).toISOString();
  const body = JSON.stringify({
    messageId: delivery.messageId,
    confirmationCode: delivery.confirmationCode,
    reservationId: delivery.reservationId,
    ...(delivery.channel ? { channel: delivery.channel } : {}),
    attempt: delivery.attempts,
    sentAt,
    ackToken: makeAckToken(config.ackSecret, delivery.messageId, delivery.attempts),
  });
  const baseUrl = config.guestBaseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/devices/${encodeURIComponent(delivery.guest)}/inbox`;

  const attempt = (fields: Pick<DeliveryAttempt, 'outcome' | 'httpStatus' | 'error'>): DeliveryAttempt => ({
    attempt: delivery.attempts,
    sentAt,
    latencyMs: Math.max(0, now() - startedAt),
    ...fields,
  });

  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      // The signature covers exactly the string we send, so the body is serialized once, above.
      headers: { 'content-type': 'application/json', 'x-signature': signBody(config.webhookSecret, body) },
      body,
      signal: AbortSignal.timeout(config.sendTimeoutMs),
    });
    const result = attempt({
      outcome: response.ok ? 'accepted' : 'rejected',
      httpStatus: response.status,
      error: null,
    });
    // Reading the body to the end frees the connection for reuse. The status is already known, so a
    // failure here (like the timeout firing mid-body) does not change the outcome.
    await response.arrayBuffer().catch(() => undefined);
    return result;
  } catch (error) {
    return attempt({ outcome: 'network_error', httpStatus: null, error: describeError(error, config.sendTimeoutMs) });
  }
}

function describeError(error: unknown, timeoutMs: number): string {
  if (!(error instanceof Error)) return 'unknown error';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return `timeout after ${timeoutMs} ms`;
  // fetch hides the useful part (ECONNREFUSED, ECONNRESET) in `cause`.
  const cause = error.cause as { code?: unknown } | undefined;
  const code = typeof cause?.code === 'string' ? cause.code : null;
  const message = code ? `${error.message}: ${code}` : error.message;
  return message.slice(0, MAX_ERROR_LENGTH);
}
