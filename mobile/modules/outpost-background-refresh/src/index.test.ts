import { requireOptionalNativeModule } from 'expo-modules-core';

import {
  OUTPOST_BACKGROUND_REFRESH_MODULE_NAME,
  OUTPOST_BACKGROUND_REFRESH_STATUS,
  addExpirationListener,
  getStatusAsync,
  isOutpostBackgroundRefreshAvailable,
  registerTaskAsync,
  unregisterTaskAsync,
} from './index';

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: jest.fn(),
}));

const mockedRequireOptional = requireOptionalNativeModule as jest.Mock;

describe('outpost-background-refresh JS bridge', () => {
  beforeEach(() => {
    mockedRequireOptional.mockReset();
  });

  it('degrades gracefully when the native module is unavailable', async () => {
    mockedRequireOptional.mockReturnValue(null);

    expect(isOutpostBackgroundRefreshAvailable()).toBe(false);
    await expect(getStatusAsync()).resolves.toBe(OUTPOST_BACKGROUND_REFRESH_STATUS.Restricted);
    await expect(registerTaskAsync('outpost-background-mail-send')).resolves.toBeUndefined();
    await expect(unregisterTaskAsync('outpost-background-mail-send')).resolves.toBeUndefined();

    const sub = addExpirationListener(jest.fn());
    expect(() => sub.remove()).not.toThrow();
  });

  it('forwards status, registration options, unregistration, and expiration events to native module', async () => {
    const remove = jest.fn();
    const listeners: ((event: { trigger?: string }) => void)[] = [];
    const native = {
      getStatusAsync: jest.fn(async () => OUTPOST_BACKGROUND_REFRESH_STATUS.Available),
      registerTaskAsync: jest.fn(async () => undefined),
      unregisterTaskAsync: jest.fn(async () => undefined),
      addListener: jest.fn((_eventName: string, listener: (event: { trigger?: string }) => void) => {
        listeners.push(listener);
        return { remove };
      }),
    };
    mockedRequireOptional.mockReturnValue(native);

    expect(isOutpostBackgroundRefreshAvailable()).toBe(true);
    expect(mockedRequireOptional).toHaveBeenCalledWith(OUTPOST_BACKGROUND_REFRESH_MODULE_NAME);

    await expect(getStatusAsync()).resolves.toBe(OUTPOST_BACKGROUND_REFRESH_STATUS.Available);

    await registerTaskAsync('outpost-background-mail-send', {
      minimumInterval: 15,
      processingInterval: 60,
      processingRequiresExternalPower: true,
    });
    expect(native.registerTaskAsync).toHaveBeenCalledWith('outpost-background-mail-send', {
      minimumInterval: 15,
      processingInterval: 60,
      processingRequiresExternalPower: true,
    });

    await unregisterTaskAsync('outpost-background-mail-send');
    expect(native.unregisterTaskAsync).toHaveBeenCalledWith('outpost-background-mail-send');

    const onExpire = jest.fn();
    const sub = addExpirationListener(onExpire);
    expect(listeners).toHaveLength(1);
    listeners[0]?.({ trigger: 'app_refresh' });
    expect(onExpire).toHaveBeenCalledWith({ trigger: 'app_refresh' });
    sub.remove();
    expect(remove).toHaveBeenCalledTimes(1);
  });
});
