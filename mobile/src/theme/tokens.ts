import {
  breakpoints,
  chromeMetrics,
  fontFamilies,
  getPaletteTokens,
  paletteNames,
  radii,
  spacing,
  surfaceMetrics as designSurfaceMetrics,
  typography,
  type ModePreference,
  type PaletteColors,
  type PaletteId,
  type PaletteShadows,
  type ResolvedColorMode,
  type SurfaceMetrics,
} from '@outpost/design-tokens';

export {
  breakpoints,
  chromeMetrics,
  fontFamilies,
  getPaletteTokens,
  overlayScrim,
  paletteIds,
  paletteNames,
  palettes,
  radii,
  spacing,
  typography,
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

/**
 * Native mobile renders exclusively in the single edge-to-edge `'phone'` look on
 * phones and `'flat'` (Flat Architectural) on tablets (ADR-0008, ADR-0035).
 */
export type MobileEffectiveSurface = 'phone' | 'flat';

/**
 * Mobile surface metrics narrowed strictly to `'phone'` and `'flat'` so desktop
 * `'inset'` / `'hybrid'` framing cannot be read via `@/theme`.
 */
export const surfaceMetrics = {
  flat: designSurfaceMetrics.flat,
  phone: designSurfaceMetrics.phone,
} as const satisfies Record<MobileEffectiveSurface, SurfaceMetrics>;

export const layout = {
  breakpoints,
  spacing,
  radii,
  chromeMetrics,
  surfaceMetrics,
} as const;

export interface ThemeResolutionInput {
  readonly paletteId: PaletteId;
  readonly mode: ModePreference;
  readonly systemColorScheme: ResolvedColorMode | null | undefined;
  readonly isPhone: boolean;
}

export interface ResolvedTheme {
  readonly paletteId: PaletteId;
  readonly paletteName: string;
  readonly mode: ModePreference;
  readonly colorMode: ResolvedColorMode;
  readonly effectiveSurface: MobileEffectiveSurface;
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
  // Native mobile locks phones to the single phone look and tablets to Flat Architectural.
  const effectiveSurface: MobileEffectiveSurface = input.isPhone ? 'phone' : 'flat';

  return {
    paletteId: input.paletteId,
    paletteName: paletteNames[input.paletteId],
    mode: input.mode,
    colorMode,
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
