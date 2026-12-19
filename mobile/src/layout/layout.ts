import {
  breakpoints,
  type EffectiveSurface,
  type SurfaceStyle,
} from '@outpost/design-tokens';

export interface LayoutInput {
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly shortSide: number;
}

export type LayoutPresentation =
  | 'phone-upright'
  | 'phone-sideways'
  | 'rail-one-pane'
  | 'rail-two-pane';

export type NavigationMode = 'bottom-tabs' | 'sideways-strip' | 'rail';

export interface ResponsiveLayout {
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly shortSide: number;
  readonly isPhone: boolean;
  readonly isTablet: boolean;
  readonly presentation: LayoutPresentation;
  readonly navigationMode: NavigationMode;
  /** Always `'phone'` on phones and `'flat'` (Flat Architectural) on tablets. */
  readonly effectiveSurface: 'phone' | 'flat';
  readonly paneCount: 1 | 2;
  readonly canShowWorkbench: boolean;
  readonly canShowTasksBoard: boolean;
  readonly isNarrowPhone: boolean;
  readonly isCompactLandscape: boolean;
}

const COMPACT_LANDSCAPE_MAX_HEIGHT = 360;

/**
 * Pure responsive layout decision implementing ADR-0035 breakpoints:
 * - Short side < 600pt always uses the phone layout (even when rotated sideways).
 * - Width >= 600pt on non-phone windows switches to the Navigation Rail.
 * - Width >= 768pt on non-phone windows enables Workbench and Tasks Board.
 * - Width >= 800pt on non-phone windows shows two panes side by side.
 */
export function computeLayout(input: LayoutInput): ResponsiveLayout {
  const { windowWidth, windowHeight, shortSide } = input;
  const isPhone = shortSide < breakpoints.phoneShortSideMax;
  const isNarrowPhone = windowWidth <= breakpoints.narrowPhoneMaxWidth;

  if (isPhone) {
    const isSideways = windowWidth > windowHeight;
    const presentation: LayoutPresentation = isSideways ? 'phone-sideways' : 'phone-upright';
    const navigationMode: NavigationMode = isSideways ? 'sideways-strip' : 'bottom-tabs';
    const isCompactLandscape = isSideways && windowHeight <= COMPACT_LANDSCAPE_MAX_HEIGHT;

    return {
      windowWidth,
      windowHeight,
      shortSide,
      isPhone: true,
      isTablet: false,
      presentation,
      navigationMode,
      effectiveSurface: 'phone',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone,
      isCompactLandscape,
    };
  }

  const navigationMode: NavigationMode =
    windowWidth >= breakpoints.railMinWidth ? 'rail' : 'bottom-tabs';
  const canShowWorkbench = windowWidth >= breakpoints.tabletFeatureMinWidth;
  const canShowTasksBoard = windowWidth >= breakpoints.tabletFeatureMinWidth;
  const paneCount: 1 | 2 = windowWidth >= breakpoints.twoPaneMinWidth ? 2 : 1;
  const presentation: LayoutPresentation =
    paneCount === 2
      ? 'rail-two-pane'
      : navigationMode === 'rail'
        ? 'rail-one-pane'
        : 'phone-upright';

  return {
    windowWidth,
    windowHeight,
    shortSide,
    isPhone: false,
    isTablet: true,
    presentation,
    navigationMode,
    effectiveSurface: 'flat',
    paneCount,
    canShowWorkbench,
    canShowTasksBoard,
    isNarrowPhone,
    isCompactLandscape: false,
  };
}

/**
 * Resolves the active Surface style for a layout decision:
 * phones render the edge-to-edge `'phone'` look and tablets render Flat Architectural (`'flat'`),
 * ignoring the desktop web Surface preference while preserving it for server sync.
 */
export function resolveEffectiveSurface(
  layout: Pick<ResponsiveLayout, 'isPhone'>,
  _savedSurface: SurfaceStyle,
): EffectiveSurface {
  return layout.isPhone ? 'phone' : 'flat';
}
