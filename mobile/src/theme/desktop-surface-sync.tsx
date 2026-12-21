import React, { createContext, useContext, useMemo, useState } from 'react';
import type { SurfaceStyle } from '@outpost/design-tokens';

/**
 * Dedicated Settings-sync channel for the user's saved desktop Surface preference
 * (`'inset' | 'hybrid' | 'flat'`).
 *
 * Intentionally NOT exported from `@/theme` (`mobile/src/theme/index.ts`) so UI
 * components cannot accidentally read raw desktop `surface` and leak Inset & Cards
 * framing onto native mobile tablets (ADR-0008, ADR-0035, Spec #1191 / Ticket #1197).
 *
 * Only Settings Appearance sync (`AppearanceScreen`, `ShellUserMenu` mode persistence,
 * and `RootProviders`'s `ThemeControllerBridge`) should import this module.
 */
export interface DesktopSurfaceSyncContextValue {
  readonly desktopSurface: SurfaceStyle;
  readonly setDesktopSurface: (surface: SurfaceStyle) => void;
}

const DesktopSurfaceSyncContext = createContext<DesktopSurfaceSyncContextValue | null>(null);

export interface DesktopSurfaceSyncProviderProps {
  readonly children: React.ReactNode;
  readonly initialDesktopSurface?: SurfaceStyle;
}

export function DesktopSurfaceSyncProvider({
  children,
  initialDesktopSurface = 'flat',
}: DesktopSurfaceSyncProviderProps) {
  const [desktopSurface, setDesktopSurface] = useState<SurfaceStyle>(initialDesktopSurface);

  const value = useMemo<DesktopSurfaceSyncContextValue>(
    () => ({
      desktopSurface,
      setDesktopSurface,
    }),
    [desktopSurface],
  );

  return (
    <DesktopSurfaceSyncContext.Provider value={value}>
      {children}
    </DesktopSurfaceSyncContext.Provider>
  );
}

export function useDesktopSurfaceSync(): DesktopSurfaceSyncContextValue {
  const ctx = useContext(DesktopSurfaceSyncContext);
  if (!ctx) {
    throw new Error('useDesktopSurfaceSync must be used within a ThemeProvider');
  }
  return ctx;
}
