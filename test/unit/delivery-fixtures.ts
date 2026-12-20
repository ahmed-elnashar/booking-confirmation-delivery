import { loadConfig } from '../../src/config';
import type { Booking, Config, Delivery, Store } from '../../src/types';
import { TEST_SECRETS } from '../secrets';

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig(TEST_SECRETS), store: 'memory', guestBaseUrl: 'http://guest.test', ...overrides };
}

export function makeDelivery(overrides: Partial<Delivery> = {}): Delivery {
  return {
    messageId: 'msg-1',
    reservationId: 'R1',
    guest: 'ana@example.com',
    confirmationCode: 'zq7x9',
    state: 'PENDING',
    attempts: 0,
    nextAttemptAt: 0,
    leaseUntil: null,
    stuck: false,
    createdAt: '2026-12-20T10:00:00.000Z',
    deliveredAt: null,
    history: [],
    ...overrides,
  };
}

/** Inserts a booking and its delivery. The code is derived from the index so each one is unique. */
export async function addDelivery(store: Store, index: number, overrides: Partial<Delivery> = {}): Promise<Delivery> {
  const confirmationCode = `c${String(index).padStart(4, '0')}`;
  const delivery = makeDelivery({
    messageId: `msg-${index}`,
    reservationId: `R${index}`,
    confirmationCode,
    ...overrides,
  });
  const booking: Booking = {
    reservationId: delivery.reservationId,
    guest: delivery.guest,
    confirmationCode: delivery.confirmationCode,
    createdAt: delivery.createdAt,
  };
  const result = await store.createBooking(booking, delivery);
  if (!result.ok) throw new Error(`could not add delivery ${index}: ${result.reason}`);
  return delivery;
}
