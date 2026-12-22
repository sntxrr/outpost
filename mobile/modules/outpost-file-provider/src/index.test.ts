/** @jest-environment node */
import {
  DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
  createMemoryFileProviderBridge,
  createNativeFileProviderBridge,
  isNativeOutpostFileProviderAvailable,
} from './index';

describe('outpost-file-provider TypeScript bridge', () => {
  it('registers, lists, signals workingSet/folder enumerators, and removes domains in memory bridge', async () => {
    const bridge = createMemoryFileProviderBridge();
    expect(await bridge.listDomains()).toEqual([]);
    expect(await bridge.signalEnumerator()).toBe(false);

    const registered = await bridge.registerDomain();
    expect(registered).toEqual({
      id: DEFAULT_FILE_PROVIDER_DOMAIN_ID,
      displayName: DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
    });
    expect(await bridge.listDomains()).toEqual([registered]);

    expect(await bridge.signalEnumerator()).toBe(true);
    expect(
      await bridge.signalEnumerator({
        domainId: DEFAULT_FILE_PROVIDER_DOMAIN_ID,
        containerIdentifier: 'itm_folder_1',
      }),
    ).toBe(true);
    expect(bridge.getSignals()).toEqual([
      { domainId: DEFAULT_FILE_PROVIDER_DOMAIN_ID, containerIdentifier: 'workingSet' },
      { domainId: DEFAULT_FILE_PROVIDER_DOMAIN_ID, containerIdentifier: 'itm_folder_1' },
    ]);

    expect(await bridge.removeDomain()).toBe(true);
    expect(await bridge.removeDomain()).toBe(false);
    expect(await bridge.listDomains()).toEqual([]);
    expect(bridge.getClearStateCount()).toBe(2);
  });

  it('removes all domains and clears state cleanly on sign-out teardown', async () => {
    const bridge = createMemoryFileProviderBridge({
      initialDomains: [
        { id: 'outpost-drive', displayName: 'Outpost Drive' },
        { id: 'outpost-drive-legacy', displayName: 'Legacy Drive' },
      ],
    });

    expect(await bridge.removeAllDomains()).toBe(2);
    expect(await bridge.listDomains()).toEqual([]);
    expect(bridge.getClearStateCount()).toBe(1);

    await bridge.clearState();
    expect(bridge.getClearStateCount()).toBe(2);
  });

  it('reports native module unavailable in Node/Jest and falls back safely on non-iOS reads/teardown', async () => {
    expect(isNativeOutpostFileProviderAvailable()).toBe(false);
    const bridge = createNativeFileProviderBridge();

    expect(await bridge.listDomains()).toEqual([]);
    expect(await bridge.removeDomain()).toBe(false);
    expect(await bridge.removeAllDomains()).toBe(0);
    expect(await bridge.signalEnumerator()).toBe(false);
    await expect(bridge.clearState()).resolves.toBeUndefined();
    await expect(bridge.registerDomain()).rejects.toThrow(/OutpostFileProvider native module/);
  });
});
