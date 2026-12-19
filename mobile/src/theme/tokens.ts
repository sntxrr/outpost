import {
  breakpoints,
  chromeMetrics,
  fontFamilies,
  getPaletteTokens,
  paletteNames,
  radii,
  spacing,
  surfaceMetrics,
  typography,
  type EffectiveSurface,
  type ModePreference,
  type PaletteColors,
  type PaletteId,
  type PaletteShadows,
  type ResolvedColorMode,
  type SurfaceMetrics,
  type SurfaceStyle,
} from '@outpost/design-tokens';

export {
  breakpoints,
  chromeMetrics,
  fontFamilies,
  getPaletteTokens,
  layout,
  overlayScrim,
  paletteIds,
  paletteNames,
  palettes,
  radii,
  spacing,
  surfaceMetrics,
  typography,
  type EffectiveSurface,
  type ModePreference,
  type PaletteColors,
  type PaletteDefinition,
  type PaletteId,
  type PaletteModeTokens,
  type PaletteShadows,
  type ResolvedColorMode,
  type ShadowToken,
  type SurfaceMetrics,
  type SurfaceStyle,
  type TypeStyle,
} from '@outpost/design-tokens';

export interface ThemeResolutionInput {
  readonly paletteId: PaletteId;
  readonly mode: ModePreference;
  readonly systemColorScheme: ResolvedColorMode | null | undefined;
  readonly surface: SurfaceStyle;
  readonly isPhone: boolean;
}

export interface ResolvedTheme {
  readonly paletteId: PaletteId;
  readonly paletteName: string;
  readonly mode: ModePreference;
  readonly colorMode: ResolvedColorMode;
  readonly savedSurface: SurfaceStyle;
  readonly effectiveSurface: EffectiveSurface;
  readonly colors: PaletteColors;
  readonly shadows: PaletteShadows;
  readonly surfaceMetrics: SurfaceMetrics;
  readonly spacing: typeof spacing;
  readonly radii: typeof radii;
  readonly breakpoints: typeof breakpoints;
  readonly chromeMetrics: typeof chromeMetrics;
  readonly fontFamilies: typeof fontFamilies;
  readonly typography: typeof typography;
}

export function resolveColorMode(
  mode: ModePreference,
  systemColorScheme: ResolvedColorMode | null | undefined,
): ResolvedColorMode {
  if (mode === 'light' || mode === 'dark') {
    return mode;
  }
  return systemColorScheme === 'dark' ? 'dark' : 'light';
}

export function resolveTheme(input: ThemeResolutionInput): ResolvedTheme {
  const colorMode = resolveColorMode(input.mode, input.systemColorScheme);
  const tokens = getPaletteTokens(input.paletteId, colorMode);
  // Mobile unifies on Flat Architectural everywhere (single phone look on phones,
  // full-bleed Flat Architectural on tablets) while preserving saved desktop Surface preference.
  const effectiveSurface: EffectiveSurface = input.isPhone ? 'phone' : 'flat';

  return {
    paletteId: input.paletteId,
    paletteName: paletteNames[input.paletteId],
    mode: input.mode,
    colorMode,
    savedSurface: input.surface,
    effectiveSurface,
    colors: tokens.colors,
    shadows: tokens.shadows,
    surfaceMetrics: surfaceMetrics[effectiveSurface],
    spacing,
    radii,
    breakpoints,
    chromeMetrics,
    fontFamilies,
    typography,
  };
}
