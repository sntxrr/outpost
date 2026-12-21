import React, { createContext, useContext, useMemo, useState } from 'react';
import { useColorScheme } from 'react-native';

import { useResponsiveLayout } from '../layout';
import { DesktopSurfaceSyncProvider } from './desktop-surface-sync';
import {
  resolveTheme,
  type MobileEffectiveSurface,
  type ModePreference,
  type PaletteId,
  type ResolvedColorMode,
  type ResolvedTheme,
} from './tokens';

export interface ModePreferenceOption {
  readonly id: ModePreference;
  readonly label: string;
}

export const MODE_PREFERENCE_OPTIONS: readonly ModePreferenceOption[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
] as const;

export interface ThemeContextValue {
  readonly theme: ResolvedTheme;
  readonly paletteId: PaletteId;
  readonly mode: ModePreference;
  readonly colorScheme: ResolvedColorMode;
  readonly effectiveSurface: MobileEffectiveSurface;
  readonly isPhone: boolean;
  readonly syncWithAccount: boolean;
  readonly setPaletteId: (paletteId: PaletteId) => void;
  readonly setMode: (mode: ModePreference) => void;
  readonly setSyncWithAccount: (sync: boolean) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export interface ThemeProviderProps {
  readonly children: React.ReactNode;
  readonly initialPaletteId?: PaletteId;
  readonly initialMode?: ModePreference;
  readonly initialSyncWithAccount?: boolean;
}

export function ThemeProvider({
  children,
  initialPaletteId = 'graphite',
  initialMode = 'system',
  initialSyncWithAccount = true,
}: ThemeProviderProps) {
  const [paletteId, setPaletteId] = useState<PaletteId>(initialPaletteId);
  const [mode, setMode] = useState<ModePreference>(initialMode);
  const [syncWithAccount, setSyncWithAccount] = useState<boolean>(initialSyncWithAccount);

  const systemScheme = useColorScheme();
  const responsiveLayout = useResponsiveLayout();
  const isPhone = responsiveLayout.isPhone;

  const theme = useMemo(
    () =>
      resolveTheme({
        paletteId,
        mode,
        systemColorScheme: systemScheme === 'dark' ? 'dark' : 'light',
        isPhone,
      }),
    [paletteId, mode, systemScheme, isPhone],
  );

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      paletteId: theme.paletteId,
      mode: theme.mode,
      colorScheme: theme.colorMode,
      effectiveSurface: theme.effectiveSurface,
      isPhone,
      syncWithAccount,
      setPaletteId,
      setMode,
      setSyncWithAccount,
    }),
    [theme, isPhone, syncWithAccount],
  );

  return (
    <DesktopSurfaceSyncProvider>
      <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
    </DesktopSurfaceSyncProvider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
}
