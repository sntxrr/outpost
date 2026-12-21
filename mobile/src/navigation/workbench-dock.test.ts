import {
  INITIAL_WORKBENCH_SHELL_STATE,
  WORKBENCH_DOCK_MIN_WIDTH,
  canDockWorkbench,
  effectiveWorkbenchTab,
  parseWorkbenchDockPrefs,
  reduceWorkbenchShellState,
  resolveWorkbenchVisibility,
  workbenchDockPrefsOf,
  type WorkbenchShellState,
} from './workbench-helpers';

const WIDE = { canDock: true, canShowWorkbench: true };
const MEDIUM = { canDock: false, canShowWorkbench: true };
const NARROW = { canDock: false, canShowWorkbench: false };

function visibility(state: WorkbenchShellState, ctx: typeof WIDE) {
  return resolveWorkbenchVisibility(state, ctx);
}

describe('Workbench Pin-to-Dock state', () => {
  it('docks only on tablets at least 1024pt wide', () => {
    expect(WORKBENCH_DOCK_MIN_WIDTH).toBe(1024);
    expect(canDockWorkbench({ windowWidth: 1023, canShowWorkbench: true })).toBe(false);
    expect(canDockWorkbench({ windowWidth: 1024, canShowWorkbench: true })).toBe(true);
    // A wide window that cannot show Workbench at all (a phone) never docks.
    expect(canDockWorkbench({ windowWidth: 1100, canShowWorkbench: false })).toBe(false);
  });

  it('pinning docks the open Workbench, and unpinning lets it float again without closing it', () => {
    let state = reduceWorkbenchShellState(INITIAL_WORKBENCH_SHELL_STATE, { type: 'toggle' }, WIDE);
    expect(visibility(state, WIDE)).toEqual({ open: true, docked: false });

    state = reduceWorkbenchShellState(state, { type: 'toggle-pin' }, WIDE);
    expect(state.pinned).toBe(true);
    expect(visibility(state, WIDE)).toEqual({ open: true, docked: true });

    state = reduceWorkbenchShellState(state, { type: 'toggle-pin' }, WIDE);
    expect(state.pinned).toBe(false);
    expect(visibility(state, WIDE)).toEqual({ open: true, docked: false });
  });

  it('closing a docked Workbench keeps it pinned, so reopening docks it again', () => {
    let state = reduceWorkbenchShellState(INITIAL_WORKBENCH_SHELL_STATE, { type: 'toggle' }, WIDE);
    state = reduceWorkbenchShellState(state, { type: 'toggle-pin' }, WIDE);
    state = reduceWorkbenchShellState(state, { type: 'close' }, WIDE);
    expect(state.pinned).toBe(true);
    expect(visibility(state, WIDE)).toEqual({ open: false, docked: false });

    state = reduceWorkbenchShellState(state, { type: 'toggle' }, WIDE);
    expect(visibility(state, WIDE)).toEqual({ open: true, docked: true });
  });

  it('a pinned Workbench opened while too narrow to dock docks (not floats) once the window widens', () => {
    let state = reduceWorkbenchShellState(INITIAL_WORKBENCH_SHELL_STATE, { type: 'toggle-pin' }, WIDE);
    state = reduceWorkbenchShellState(state, { type: 'open' }, MEDIUM);
    expect(visibility(state, MEDIUM)).toEqual({ open: true, docked: false });

    state = reduceWorkbenchShellState(state, { type: 'dock-available' }, WIDE);
    expect(visibility(state, WIDE)).toEqual({ open: true, docked: true });
    expect(state.floatingRequested).toBe(false);
  });

  it('a pinned Workbench peeked while narrow hides again on the next narrowing instead of floating', () => {
    let state = reduceWorkbenchShellState(INITIAL_WORKBENCH_SHELL_STATE, { type: 'toggle-pin' }, WIDE);
    state = reduceWorkbenchShellState(state, { type: 'open' }, WIDE);
    expect(visibility(state, MEDIUM)).toEqual({ open: false, docked: false });

    // Peek at it as a floating drawer while narrow, then widen and narrow again.
    state = reduceWorkbenchShellState(state, { type: 'open' }, MEDIUM);
    state = reduceWorkbenchShellState(state, { type: 'dock-available' }, WIDE);
    expect(visibility(state, WIDE)).toEqual({ open: true, docked: true });
    expect(visibility(state, MEDIUM)).toEqual({ open: false, docked: false });
  });

  it('an unpinned floating Workbench stays floating when the window widens', () => {
    let state = reduceWorkbenchShellState(INITIAL_WORKBENCH_SHELL_STATE, { type: 'open' }, MEDIUM);
    state = reduceWorkbenchShellState(state, { type: 'dock-available' }, WIDE);
    expect(visibility(state, WIDE)).toEqual({ open: true, docked: false });
  });

  it('hides a docked Workbench when the window narrows below 1024pt and docks it again when it widens', () => {
    let state = reduceWorkbenchShellState(INITIAL_WORKBENCH_SHELL_STATE, { type: 'toggle' }, WIDE);
    state = reduceWorkbenchShellState(state, { type: 'toggle-pin' }, WIDE);

    // 768–1023pt: it would cover the App, so it hides rather than floating.
    expect(visibility(state, MEDIUM)).toEqual({ open: false, docked: false });
    // Phones / under 768pt: hidden too.
    expect(visibility(state, NARROW)).toEqual({ open: false, docked: false });
    expect(visibility(state, WIDE)).toEqual({ open: true, docked: true });
  });

  it('opening Workbench while pinned but narrow floats it, and a navigating tap closes it there', () => {
    let state: WorkbenchShellState = { ...INITIAL_WORKBENCH_SHELL_STATE, pinned: true };
    state = reduceWorkbenchShellState(state, { type: 'toggle' }, MEDIUM);
    expect(visibility(state, MEDIUM)).toEqual({ open: true, docked: false });

    state = reduceWorkbenchShellState(state, { type: 'navigate-auto-close' }, MEDIUM);
    expect(visibility(state, MEDIUM)).toEqual({ open: false, docked: false });
    expect(state.pinned).toBe(true);
  });

  it('a floating Workbench hidden by narrowing under 768pt comes back when the window widens', () => {
    const state = reduceWorkbenchShellState(INITIAL_WORKBENCH_SHELL_STATE, { type: 'toggle' }, WIDE);
    expect(visibility(state, NARROW).open).toBe(false);
    expect(visibility(state, WIDE).open).toBe(true);
  });

  it('opening on a tab (Universal Create → Scratchpad) opens Workbench on that tab', () => {
    const state = reduceWorkbenchShellState(
      INITIAL_WORKBENCH_SHELL_STATE,
      { type: 'open', tab: 'scratchpad' },
      WIDE,
    );
    expect(state.tab).toBe('scratchpad');
    expect(visibility(state, WIDE).open).toBe(true);
    expect(state.focusScratchpadRequest).toBe(1);
  });

  it('persists only the pin and whether the dock is open, and reads stored values defensively', () => {
    let state = reduceWorkbenchShellState(INITIAL_WORKBENCH_SHELL_STATE, { type: 'toggle' }, WIDE);
    state = reduceWorkbenchShellState(state, { type: 'toggle-pin' }, WIDE);
    expect(workbenchDockPrefsOf(state)).toEqual({ pinned: true, dockOpen: true });

    expect(parseWorkbenchDockPrefs({ pinned: true, dockOpen: false })).toEqual({ pinned: true, dockOpen: false });
    expect(parseWorkbenchDockPrefs(null)).toEqual({ pinned: false, dockOpen: false });
    expect(parseWorkbenchDockPrefs({ pinned: 'yes' })).toEqual({ pinned: false, dockOpen: false });

    // A saved pinned-open dock restores open on launch.
    const hydrated = reduceWorkbenchShellState(
      INITIAL_WORKBENCH_SHELL_STATE,
      { type: 'hydrate', prefs: { pinned: true, dockOpen: true } },
      WIDE,
    );
    expect(visibility(hydrated, WIDE)).toEqual({ open: true, docked: true });
  });

  it('shows the Scratchpad tab inside the Tasks App and keeps the chosen tab elsewhere', () => {
    expect(effectiveWorkbenchTab('tasks', 'tasks')).toBe('scratchpad');
    expect(effectiveWorkbenchTab('tasks', 'email')).toBe('tasks');
    expect(effectiveWorkbenchTab('scratchpad', 'notes')).toBe('scratchpad');
  });
});
