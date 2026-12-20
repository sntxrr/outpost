import { newIdempotencyKey } from '@outpost/api-client';
import * as ExpoCrypto from 'expo-crypto';

import { installCryptoPolyfill } from './crypto-polyfill';

describe('installCryptoPolyfill', () => {
  const originalCrypto = globalThis.crypto;

  afterEach(() => {
    Object.defineProperty(globalThis, 'crypto', {
      value: originalCrypto,
      configurable: true,
      writable: true,
    });
    jest.restoreAllMocks();
  });

  it('installs getRandomValues and randomUUID when globalThis.crypto is missing (Hermes)', () => {
    jest.spyOn(ExpoCrypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView>(arr: T): T => {
      const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      for (let i = 0; i < view.length; i += 1) {
        view[i] = (i * 17 + 5) & 0xff;
      }
      return arr;
    });
    jest.spyOn(ExpoCrypto, 'randomUUID').mockReturnValue('11111111-2222-4333-8444-555555555555');

    Object.defineProperty(globalThis, 'crypto', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    installCryptoPolyfill();

    expect(typeof globalThis.crypto?.getRandomValues).toBe('function');
    expect(typeof globalThis.crypto?.randomUUID).toBe('function');

    const uuid = newIdempotencyKey();
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(globalThis.crypto.randomUUID()).toBe('11111111-2222-4333-8444-555555555555');
  });
});
