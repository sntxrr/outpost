import React, { createContext, useContext, useMemo, useState } from 'react';
import { useColorScheme } from 'react-native';

import { useResponsiveLayout } from '../layout';
import {
  resolveTheme,
  type EffectiveSurface,
  type ModePreference,
  type PaletteId,
  type ResolvedColorMode,
  type ResolvedTheme,
  type SurfaceStyle,
} from './tokens';

export interface SurfaceStyleOption {
  readonly id: SurfaceStyle;
  readonly label: string;
  readonly description: string;
}

export const SURFACE_STYLE_OPTIONS: readonly SurfaceStyleOption[] = [
  {
    id: 'inset',
    label: 'Inset & Cards',
    description: 'Elevated work sheets with carded items on the chrome canvas.',
  },
  {
    id: 'hybrid',
    label: 'Inset & Flat',
    description: 'Elevated work sheet with flat, hairline-divided rows inside.',
  },
  {
    id: 'flat',
    label: 'Flat Architectural',
    description: 'Full-bleed canvas separated by crisp 1px architectural hairlines.',
  },
] as const;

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
  readonly surface: SurfaceStyle;
  readonly effectiveSurface: EffectiveSurface;
  readonly isPhone: boolean;
  readonly syncWithAccount: boolean;
  readonly setPaletteId: (paletteId: PaletteId) => void;
  readonly setMode: (mode: ModePreference) => void;
  readonly setSurface: (surface: SurfaceStyle) => void;
  readonly setSyncWithAccount: (sync: boolean) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export interface ThemeProviderProps {
  readonly children: React.ReactNode;
  readonly initialPaletteId?: PaletteId;
  readonly initialMode?: ModePreference;
  readonly initialSurface?: SurfaceStyle;
  readonly initialSyncWithAccount?: boolean;
}

export function ThemeProvider({
  children,
  initialPaletteId = 'graphite',
  initialMode = 'system',
  initialSurface = 'flat',
  initialSyncWithAccount = true,
}: ThemeProviderProps) {
  const [paletteId, setPaletteId] = useState<PaletteId>(initialPaletteId);
  const [mode, setMode] = useState<ModePreference>(initialMode);
  const [surface, setSurface] = useState<SurfaceStyle>(initialSurface);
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
        surface,
        isPhone,
      }),
    [paletteId, mode, systemScheme, surface, isPhone],
  );

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      paletteId: theme.paletteId,
      mode: theme.mode,
      colorScheme: theme.colorMode,
      surface: theme.savedSurface,
      effectiveSurface: theme.effectiveSurface,
      isPhone,
      syncWithAccount,
      setPaletteId,
      setMode,
      setSurface,
      setSyncWithAccount,
    }),
    [theme, isPhone, syncWithAccount],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
}
