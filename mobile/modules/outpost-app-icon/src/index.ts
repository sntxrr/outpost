import { requireOptionalNativeModule } from 'expo-modules-core';

import type { ModePreference, PaletteId } from '@outpost/design-tokens';

export interface NativeOutpostAppIconModule {
  getAppIcon(): Promise<string | null>;
  setAppIcon(iconName: string | null): Promise<boolean>;
}

function getNativeModule(): NativeOutpostAppIconModule | null {
  return requireOptionalNativeModule<NativeOutpostAppIconModule>('OutpostAppIcon');
}

/**
 * Resolves the iOS alternate App Icon set name for an Outpost `(paletteId, mode)` pair.
 *
 * - `system` + `graphite` uses the primary `AppIcon` (`null`), which carries
 *   Graphite Light and Dark appearances and follows iOS appearance automatically.
 * - `system` + any other palette uses `AppIcon-<palette>-system` (adaptive Light+Dark).
 * - `light` / `dark` lock the icon to `AppIcon-<palette>-light` or `AppIcon-<palette>-dark`.
 */
export function resolveAppIconName(
  paletteId: PaletteId,
  mode: ModePreference,
): string | null {
  if (mode === 'system') {
    return paletteId === 'graphite' ? null : `AppIcon-${paletteId}-system`;
  }
  return `AppIcon-${paletteId}-${mode}`;
}

export async function getCurrentAppIconName(
  nativeModule: NativeOutpostAppIconModule | null = getNativeModule(),
): Promise<string | null> {
  if (!nativeModule) {
    return null;
  }
  try {
    return await nativeModule.getAppIcon();
  } catch {
    return null;
  }
}

export async function syncAppIconForTheme(
  paletteId: PaletteId,
  mode: ModePreference,
  nativeModule: NativeOutpostAppIconModule | null = getNativeModule(),
): Promise<boolean> {
  if (!nativeModule) {
    return false;
  }
  const target = resolveAppIconName(paletteId, mode);
  try {
    return await nativeModule.setAppIcon(target);
  } catch {
    return false;
  }
}

export {
  acquireAppIconSyncDeferral,
  isAppIconSyncDeferred,
  resetAppIconSyncDeferralsForTests,
  subscribeAppIconSyncDeferral,
  useDeferAppIconSync,
  useIsAppIconSyncDeferred,
} from './sync-deferral';
