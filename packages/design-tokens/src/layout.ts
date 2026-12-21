/**
 * Shared responsive breakpoints, spacing, radii, chrome metrics, and
 * Surface style definitions for Outpost mobile (ADR-0035, spec #1017).
 */

export type SurfaceStyle = 'inset' | 'hybrid' | 'flat';
export type EffectiveSurface = SurfaceStyle | 'phone';
export type ModePreference = 'light' | 'dark' | 'system';

/**
 * ADR-0035 responsive layout breakpoints (in logical pt / dp).
 * - Short side < 600pt always uses the phone layout (even when rotated sideways).
 * - Width >= 600pt switches from bottom tab bar to Navigation Rail.
 * - Width >= 768pt enables tablet features (Workbench drawer, Tasks Board).
 * - Width >= 800pt shows a second pane when both panes fit at minimum widths.
 */
export const breakpoints = {
  phoneShortSideMax: 600,
  railMinWidth: 600,
  tabletFeatureMinWidth: 768,
  twoPaneMinWidth: 800,
  narrowPhoneMinWidth: 320,
  narrowPhoneMaxWidth: 375,
  landscapePhoneMinHeight: 320,
} as const;

export const spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
} as const;

export const radii = {
  none: 0,
  xs: 4,
  sm: 6,
  md: 8,
  sheet: 10, // Matches web .work-surface (0.625rem)
  lg: 12,
  xl: 16,
  pill: 999,
} as const;

export const chromeMetrics = {
  touchTargetMin: 44, // Matches web --control-size on coarse touch pointers (2.75rem)
  headerHeight: 52, // Matches web --pillar-bar-size on coarse touch pointers (3.25rem)
  compactHeaderHeight: 44,
  tabBarHeight: 54, // Matches web --tab-bar-size base (3.375rem)
  sidewaysStripWidth: 52,
  navigationRailWidth: 56, // Fixed slim icons-only tablet rail (ADR-0008, ADR-0035)
  sidebarWidth: 232, // Matches web .pillar-panes (14.5rem)
  listPaneMinWidth: 300,
  detailPaneMinWidth: 420,
  hairlineWidth: 1,
} as const;

export interface SurfaceMetrics {
  readonly kind: EffectiveSurface;
  readonly workSurfaceMargin: number;
  readonly workSurfaceRadius: number;
  readonly workSurfaceUsesShadow: boolean;
  readonly workSurfaceBorderWidth: number;
  readonly contentPaddingHorizontal: number;
  readonly itemUsesCard: boolean;
  readonly itemRadius: number;
  readonly itemGap: number;
  readonly usesHairlineDividers: boolean;
}

/**
 * Distinct geometry for the three tablet Surface styles (`inset`, `hybrid`, `flat`)
 * and the single edge-to-edge `phone` look (spec #1002 & ADR-0035).
 */
export const surfaceMetrics = {
  inset: {
    kind: 'inset',
    workSurfaceMargin: spacing.md,
    workSurfaceRadius: radii.sheet,
    workSurfaceUsesShadow: true,
    workSurfaceBorderWidth: 1,
    contentPaddingHorizontal: spacing.lg,
    itemUsesCard: true,
    itemRadius: radii.sheet,
    itemGap: spacing.sm,
    usesHairlineDividers: false,
  },
  hybrid: {
    kind: 'hybrid',
    workSurfaceMargin: spacing.md,
    workSurfaceRadius: radii.sheet,
    workSurfaceUsesShadow: true,
    workSurfaceBorderWidth: 1,
    contentPaddingHorizontal: spacing.lg,
    itemUsesCard: false,
    itemRadius: radii.none,
    itemGap: 0,
    usesHairlineDividers: true,
  },
  flat: {
    kind: 'flat',
    workSurfaceMargin: 0,
    workSurfaceRadius: radii.none,
    workSurfaceUsesShadow: false,
    workSurfaceBorderWidth: 0,
    contentPaddingHorizontal: spacing.lg,
    itemUsesCard: false,
    itemRadius: radii.none,
    itemGap: 0,
    usesHairlineDividers: true,
  },
  phone: {
    kind: 'phone',
    workSurfaceMargin: 0,
    workSurfaceRadius: radii.none,
    workSurfaceUsesShadow: false,
    workSurfaceBorderWidth: 0,
    contentPaddingHorizontal: spacing.md,
    itemUsesCard: false,
    itemRadius: radii.none,
    itemGap: 0,
    usesHairlineDividers: true,
  },
} as const satisfies Record<EffectiveSurface, SurfaceMetrics>;

export const layout = {
  breakpoints,
  spacing,
  radii,
  chromeMetrics,
  surfaceMetrics,
} as const;
