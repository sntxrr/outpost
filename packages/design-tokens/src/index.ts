export {
  overlayScrim,
  paletteIds,
  paletteNames,
  palettes,
  type PaletteColors,
  type PaletteDefinition,
  type PaletteId,
  type PaletteModeTokens,
  type PaletteShadows,
  type ResolvedColorMode,
  type ShadowToken,
} from './generated';

export {
  breakpoints,
  chromeMetrics,
  layout,
  radii,
  spacing,
  surfaceMetrics,
  type EffectiveSurface,
  type ModePreference,
  type SurfaceMetrics,
  type SurfaceStyle,
} from './layout';

export { fontFamilies, typography, type TypeStyle } from './typography';

import { palettes, type PaletteId, type PaletteModeTokens, type ResolvedColorMode } from './generated';

export function getPaletteTokens(
  paletteId: PaletteId,
  mode: ResolvedColorMode,
): PaletteModeTokens {
  return palettes[paletteId][mode];
}
