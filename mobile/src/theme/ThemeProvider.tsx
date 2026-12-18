import React, { createContext, useContext, useMemo, useState } from 'react';
import { useColorScheme, useWindowDimensions } from 'react-native';

import {
  breakpoints,
  resolveTheme,
  type ModePreference,
  type PaletteId,
  type ResolvedTheme,
  type SurfaceStyle,
} from './tokens';

export interface ThemeContextValue {
  readonly theme: ResolvedTheme;
  readonly setPaletteId: (paletteId: PaletteId) => void;
  readonly setMode: (mode: ModePreference) => void;
  readonly setSurface: (surface: SurfaceStyle) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export interface ThemeProviderProps {
  readonly children: React.ReactNode;
  readonly initialPaletteId?: PaletteId;
  readonly initialMode?: ModePreference;
  readonly initialSurface?: SurfaceStyle;
}

export function ThemeProvider({
  children,
  initialPaletteId = 'graphite',
  initialMode = 'system',
  initialSurface = 'inset',
}: ThemeProviderProps) {
  const [paletteId, setPaletteId] = useState<PaletteId>(initialPaletteId);
  const [mode, setMode] = useState<ModePreference>(initialMode);
  const [surface, setSurface] = useState<SurfaceStyle>(initialSurface);

  const systemScheme = useColorScheme();
  const { width, height } = useWindowDimensions();
  const shortSide = Math.min(width, height);
  const isPhone = shortSide < breakpoints.phoneShortSideMax;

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
      setPaletteId,
      setMode,
      setSurface,
    }),
    [theme],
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
