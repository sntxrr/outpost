import * as ExpoCrypto from 'expo-crypto';

/**
 * Installs `globalThis.crypto.getRandomValues` and `globalThis.crypto.randomUUID`
 * on React Native / Hermes runtimes where Web Crypto globals are absent so shared
 * packages (such as `@outpost/api-client`'s `newIdempotencyKey()`) work natively
 * without crashing at render or request time.
 */
export function installCryptoPolyfill(): void {
  const g = globalThis as {
    crypto?: {
      getRandomValues?: typeof ExpoCrypto.getRandomValues;
      randomUUID?: () => string;
    };
  };

  if (!g.crypto) {
    g.crypto = {};
  }

  if (typeof g.crypto.getRandomValues !== 'function') {
    g.crypto.getRandomValues = <T extends Parameters<typeof ExpoCrypto.getRandomValues>[0]>(
      typedArray: T,
    ): T => ExpoCrypto.getRandomValues(typedArray);
  }

  if (typeof g.crypto.randomUUID !== 'function') {
    g.crypto.randomUUID = () => ExpoCrypto.randomUUID();
  }
}

installCryptoPolyfill();
