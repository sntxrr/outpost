import { paletteIds } from '@outpost/design-tokens';

import {
  acquireAppIconSyncDeferral,
  getCurrentAppIconName,
  isAppIconSyncDeferred,
  resetAppIconSyncDeferralsForTests,
  resolveAppIconName,
  subscribeAppIconSyncDeferral,
  syncAppIconForTheme,
  type NativeOutpostAppIconModule,
} from './index';

describe('outpost-app-icon', () => {
  it('resolves primary AppIcon for graphite+system and distinct alternate icon sets for all 14 palettes', () => {
    expect(resolveAppIconName('graphite', 'system')).toBeNull();
    expect(resolveAppIconName('graphite', 'light')).toBe('AppIcon-graphite-light');
    expect(resolveAppIconName('graphite', 'dark')).toBe('AppIcon-graphite-dark');

    const resolvedNames = new Set<string>();
    for (const paletteId of paletteIds) {
      const systemName = resolveAppIconName(paletteId, 'system');
      const lightName = resolveAppIconName(paletteId, 'light');
      const darkName = resolveAppIconName(paletteId, 'dark');

      if (paletteId === 'graphite') {
        expect(systemName).toBeNull();
      } else {
        expect(systemName).toBe(`AppIcon-${paletteId}-system`);
        resolvedNames.add(systemName!);
      }
      expect(lightName).toBe(`AppIcon-${paletteId}-light`);
      expect(darkName).toBe(`AppIcon-${paletteId}-dark`);
      resolvedNames.add(lightName!);
      resolvedNames.add(darkName!);
    }

    // 13 non-graphite system sets + 14 light sets + 14 dark sets = 41 alternate sets (+ 1 primary = 42).
    expect(resolvedNames.size).toBe(41);
  });

  it('calls the native module with the resolved icon name and falls back cleanly when unavailable', async () => {
    const calls: (string | null)[] = [];
    const mockNative: NativeOutpostAppIconModule = {
      getAppIcon: async () => 'AppIcon-cobalt-dark',
      setAppIcon: async (name) => {
        calls.push(name);
        return true;
      },
    };

    expect(await getCurrentAppIconName(null)).toBeNull();
    expect(await getCurrentAppIconName(mockNative)).toBe('AppIcon-cobalt-dark');

    expect(await syncAppIconForTheme('cobalt', 'dark', null)).toBe(false);
    expect(await syncAppIconForTheme('cobalt', 'dark', mockNative)).toBe(true);
    expect(await syncAppIconForTheme('graphite', 'system', mockNative)).toBe(true);
    expect(calls).toEqual(['AppIcon-cobalt-dark', null]);
  });

  it('swallows native errors instead of throwing into React effects', async () => {
    const failingNative: NativeOutpostAppIconModule = {
      getAppIcon: async () => {
        throw new Error('unavailable');
      },
      setAppIcon: async () => {
        throw new Error('SpringBoard rejected');
      },
    };

    expect(await getCurrentAppIconName(failingNative)).toBeNull();
    expect(await syncAppIconForTheme('crimson', 'light', failingNative)).toBe(false);
  });

  it('reference-counts icon sync deferrals across overlapping Appearance and UserMenu sessions', () => {
    resetAppIconSyncDeferralsForTests();
    const notifications = jest.fn();
    const unsubscribe = subscribeAppIconSyncDeferral(notifications);

    expect(isAppIconSyncDeferred()).toBe(false);
    const releaseA = acquireAppIconSyncDeferral();
    expect(isAppIconSyncDeferred()).toBe(true);
    expect(notifications).toHaveBeenCalledTimes(1);

    const releaseB = acquireAppIconSyncDeferral();
    expect(isAppIconSyncDeferred()).toBe(true);
    expect(notifications).toHaveBeenCalledTimes(1);

    releaseA();
    expect(isAppIconSyncDeferred()).toBe(true);
    expect(notifications).toHaveBeenCalledTimes(1);

    releaseB();
    expect(isAppIconSyncDeferred()).toBe(false);
    expect(notifications).toHaveBeenCalledTimes(2);

    // Calling release twice is a safe no-op.
    releaseB();
    expect(isAppIconSyncDeferred()).toBe(false);
    expect(notifications).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
