import { describe, expect, it } from 'vitest';
import { IDEMPOTENCY_KEY_HEADER, newIdempotencyKey } from '@outpost/api-client';
import { newIdempotencyKey as webNewIdempotencyKey } from './idempotency';

const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('newIdempotencyKey', () => {
  it('exposes the Idempotency-Key header name and returns distinct RFC 4122 version 4 UUID strings', () => {
    expect(IDEMPOTENCY_KEY_HEADER).toBe('Idempotency-Key');
    expect(webNewIdempotencyKey).toBe(newIdempotencyKey);
    const first = newIdempotencyKey();
    const second = newIdempotencyKey();
    expect(first).toMatch(uuidV4Pattern);
    expect(second).toMatch(uuidV4Pattern);
    expect(first).not.toBe(second);
  });
});
