export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/**
 * Generates an RFC 4122 version 4 UUID for `Idempotency-Key` headers.
 * Uses `crypto.getRandomValues` so it also works on self-hosted Instances
 * served over plain HTTP where `crypto.randomUUID` is unavailable.
 */
export function newIdempotencyKey(): string {
  const random = crypto.getRandomValues(new Uint8Array(16));
  random[6] = (random[6]! & 0x0f) | 0x40;
  random[8] = (random[8]! & 0x3f) | 0x80;
  const hex = Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
