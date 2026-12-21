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
  /**
   * Width the active App lays itself out in. Equals the window width, except beside a
   * docked tablet `Workbench`, where it is the space left over.
   */
  readonly windowWidth: number;
  /**
   * The whole app window, including a docked `Workbench`. Use it for things drawn over
   * the entire window (modals, centered sheets), never for in-page layout.
   */
  readonly fullWindowWidth: number;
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
      fullWindowWidth: windowWidth,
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
    fullWindowWidth: windowWidth,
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
 * Layout for an App sharing the window with a docked tablet `Workbench`: pane count,
 * presentation and the Tasks `Board` follow the space left beside the dock (as they
 * would in a narrower window), while chrome decisions (phone vs tablet, Navigation Rail,
 * `Workbench` availability) keep following the real window.
 */
export function applyWorkspaceWidth(
  layout: ResponsiveLayout,
  workspaceWidth: number | null,
): ResponsiveLayout {
  if (
    workspaceWidth === null ||
    !Number.isFinite(workspaceWidth) ||
    workspaceWidth >= layout.windowWidth ||
    layout.isPhone
  ) {
    return layout;
  }
  const narrowed = computeLayout({
    windowWidth: workspaceWidth,
    windowHeight: layout.windowHeight,
    shortSide: layout.shortSide,
  });
  return {
    ...layout,
    windowWidth: workspaceWidth,
    fullWindowWidth: layout.fullWindowWidth,
    paneCount: narrowed.paneCount,
    presentation: layout.navigationMode === 'rail' && narrowed.paneCount === 1 ? 'rail-one-pane' : narrowed.presentation,
    canShowTasksBoard: narrowed.canShowTasksBoard,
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
