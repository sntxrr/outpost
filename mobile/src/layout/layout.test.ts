import {
  applyWorkspaceWidth,
  computeLayout,
  resolveEffectiveSurface,
  type LayoutInput,
  type LayoutPresentation,
  type NavigationMode,
} from './layout';

interface LayoutTableCase {
  readonly name: string;
  readonly input: LayoutInput;
  readonly expected: {
    readonly isPhone: boolean;
    readonly isTablet: boolean;
    readonly presentation: LayoutPresentation;
    readonly navigationMode: NavigationMode;
    readonly effectiveSurface: 'phone' | 'flat';
    readonly paneCount: 1 | 2;
    readonly canShowWorkbench: boolean;
    readonly canShowTasksBoard: boolean;
    readonly isNarrowPhone: boolean;
    readonly isCompactLandscape: boolean;
  };
}

const LAYOUT_CASES: readonly LayoutTableCase[] = [
  {
    name: '320pt narrow upright phone (iPhone SE 1st gen)',
    input: { windowWidth: 320, windowHeight: 568, shortSide: 320 },
    expected: {
      isPhone: true,
      isTablet: false,
      presentation: 'phone-upright',
      navigationMode: 'bottom-tabs',
      effectiveSurface: 'phone',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: true,
      isCompactLandscape: false,
    },
  },
  {
    name: '375pt upright phone (iPhone SE 3rd gen / mini)',
    input: { windowWidth: 375, windowHeight: 667, shortSide: 375 },
    expected: {
      isPhone: true,
      isTablet: false,
      presentation: 'phone-upright',
      navigationMode: 'bottom-tabs',
      effectiveSurface: 'phone',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: true,
      isCompactLandscape: false,
    },
  },
  {
    name: '390pt standard upright phone (iPhone 14/15)',
    input: { windowWidth: 390, windowHeight: 844, shortSide: 390 },
    expected: {
      isPhone: true,
      isTablet: false,
      presentation: 'phone-upright',
      navigationMode: 'bottom-tabs',
      effectiveSurface: 'phone',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '599pt upright boundary (just below tablet 600pt)',
    input: { windowWidth: 599, windowHeight: 800, shortSide: 599 },
    expected: {
      isPhone: true,
      isTablet: false,
      presentation: 'phone-upright',
      navigationMode: 'bottom-tabs',
      effectiveSurface: 'phone',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '600pt tablet rail boundary (one pane, no Workbench/Board)',
    input: { windowWidth: 600, windowHeight: 800, shortSide: 600 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'rail-one-pane',
      navigationMode: 'rail',
      effectiveSurface: 'flat',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '767pt tablet just below Workbench/Board breakpoint',
    input: { windowWidth: 767, windowHeight: 1024, shortSide: 767 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'rail-one-pane',
      navigationMode: 'rail',
      effectiveSurface: 'flat',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '768pt tablet Workbench and Tasks Board boundary (still one pane)',
    input: { windowWidth: 768, windowHeight: 1024, shortSide: 768 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'rail-one-pane',
      navigationMode: 'rail',
      effectiveSurface: 'flat',
      paneCount: 1,
      canShowWorkbench: true,
      canShowTasksBoard: true,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '799pt tablet just below two-pane breakpoint',
    input: { windowWidth: 799, windowHeight: 1024, shortSide: 799 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'rail-one-pane',
      navigationMode: 'rail',
      effectiveSurface: 'flat',
      paneCount: 1,
      canShowWorkbench: true,
      canShowTasksBoard: true,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '800pt tablet two-pane boundary',
    input: { windowWidth: 800, windowHeight: 1024, shortSide: 800 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'rail-two-pane',
      navigationMode: 'rail',
      effectiveSurface: 'flat',
      paneCount: 2,
      canShowWorkbench: true,
      canShowTasksBoard: true,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '1024x768 landscape tablet (iPad)',
    input: { windowWidth: 1024, windowHeight: 768, shortSide: 768 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'rail-two-pane',
      navigationMode: 'rail',
      effectiveSurface: 'flat',
      paneCount: 2,
      canShowWorkbench: true,
      canShowTasksBoard: true,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '568x320 compact sideways phone (320pt tall)',
    input: { windowWidth: 568, windowHeight: 320, shortSide: 320 },
    expected: {
      isPhone: true,
      isTablet: false,
      presentation: 'phone-sideways',
      navigationMode: 'sideways-strip',
      effectiveSurface: 'phone',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: false,
      isCompactLandscape: true,
    },
  },
  {
    name: '667x375 sideways phone stays phone even when width >= 600pt',
    input: { windowWidth: 667, windowHeight: 375, shortSide: 375 },
    expected: {
      isPhone: true,
      isTablet: false,
      presentation: 'phone-sideways',
      navigationMode: 'sideways-strip',
      effectiveSurface: 'phone',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '844x390 sideways large phone stays phone even when width >= 800pt',
    input: { windowWidth: 844, windowHeight: 390, shortSide: 390 },
    expected: {
      isPhone: true,
      isTablet: false,
      presentation: 'phone-sideways',
      navigationMode: 'sideways-strip',
      effectiveSurface: 'phone',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '375x1024 split-screen tablet Slide Over falls back to bottom-tabs',
    input: { windowWidth: 375, windowHeight: 1024, shortSide: 768 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'phone-upright',
      navigationMode: 'bottom-tabs',
      effectiveSurface: 'flat',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: true,
      isCompactLandscape: false,
    },
  },
  {
    name: '500x1024 split-screen tablet 1/3 window uses bottom-tabs cleanly',
    input: { windowWidth: 500, windowHeight: 1024, shortSide: 768 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'phone-upright',
      navigationMode: 'bottom-tabs',
      effectiveSurface: 'flat',
      paneCount: 1,
      canShowWorkbench: false,
      canShowTasksBoard: false,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
  {
    name: '800x600 compact landscape tablet enables two panes and Workbench/Board',
    input: { windowWidth: 800, windowHeight: 600, shortSide: 600 },
    expected: {
      isPhone: false,
      isTablet: true,
      presentation: 'rail-two-pane',
      navigationMode: 'rail',
      effectiveSurface: 'flat',
      paneCount: 2,
      canShowWorkbench: true,
      canShowTasksBoard: true,
      isNarrowPhone: false,
      isCompactLandscape: false,
    },
  },
];

describe('computeLayout', () => {
  it.each(LAYOUT_CASES)('$name', ({ input, expected }) => {
    const result = computeLayout(input);

    expect(result).toEqual({
      ...input,
      ...expected,
      fullWindowWidth: input.windowWidth,
    });
  });

  it('always resolves phone effective surface regardless of saved Surface style', () => {
    const phone = computeLayout({ windowWidth: 844, windowHeight: 390, shortSide: 390 });
    expect(resolveEffectiveSurface(phone, 'inset')).toBe('phone');
    expect(resolveEffectiveSurface(phone, 'hybrid')).toBe('phone');
    expect(resolveEffectiveSurface(phone, 'flat')).toBe('phone');
  });

  it('always resolves Flat Architectural on tablets regardless of saved Surface style', () => {
    const tablet = computeLayout({ windowWidth: 800, windowHeight: 1024, shortSide: 800 });
    expect(resolveEffectiveSurface(tablet, 'inset')).toBe('flat');
    expect(resolveEffectiveSurface(tablet, 'hybrid')).toBe('flat');
    expect(resolveEffectiveSurface(tablet, 'flat')).toBe('flat');
  });
});

describe('applyWorkspaceWidth (docked Workbench)', () => {
  it('reflows Apps beside a docked Workbench as if the window were narrower, keeping tablet chrome', () => {
    const window = computeLayout({ windowWidth: 1024, windowHeight: 768, shortSide: 768 });
    expect(window.paneCount).toBe(2);

    const workspace = applyWorkspaceWidth(window, 704);
    expect(workspace).toMatchObject({
      windowWidth: 704,
      fullWindowWidth: 1024,
      paneCount: 1,
      presentation: 'rail-one-pane',
      canShowTasksBoard: false,
      // Chrome decisions still follow the real window.
      isTablet: true,
      navigationMode: 'rail',
      canShowWorkbench: true,
      effectiveSurface: 'flat',
    });
  });

  it('keeps two panes when the space beside the dock still fits them', () => {
    const window = computeLayout({ windowWidth: 1366, windowHeight: 1024, shortSide: 1024 });
    const workspace = applyWorkspaceWidth(window, 1046);
    expect(workspace.paneCount).toBe(2);
    expect(workspace.canShowTasksBoard).toBe(true);
    expect(workspace.fullWindowWidth).toBe(1366);
  });

  it('returns the same layout object when nothing is docked', () => {
    const window = computeLayout({ windowWidth: 1024, windowHeight: 768, shortSide: 768 });
    expect(applyWorkspaceWidth(window, 1024)).toBe(window);
    expect(applyWorkspaceWidth(window, null)).toBe(window);
  });
});
